import { once } from 'node:events';
import net from 'node:net';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  storageBlobs,
  uploads,
  type DatabaseTransaction,
} from '@learnloop/db';
import { and, eq, sql } from 'drizzle-orm';
import type { Env } from '../config/env';
import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../database/database.service';
import { StorageService } from '../storage/storage.service';
import { MediaLifecycleRegistry } from './media-lifecycle';
import { blobStorageKey } from './media.constants';

const EICAR = Buffer.from(
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*',
  'ascii',
);

function asBuffer(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (typeof raw === 'string') return Buffer.from(raw);
  return Buffer.from(raw as Uint8Array);
}

type ScanOutcome =
  | { kind: 'result'; clean: boolean; note: string }
  | { kind: 'unavailable'; note: string };

/**
 * Quarantine scanner & promoter (Phase 2, Module 2).
 *
 * Uploads complete into `quarantine/` and are scanned by ClamAV's INSTREAM
 * protocol. When ClamAV is not running in development/test (`NODE_ENV` not
 * `production`), a streaming EICAR signature check keeps the flow deterministic;
 * production fails closed (leaves the object quarantined) if ClamAV is
 * unreachable. Clean uploads are promoted into content-addressable
 * `blobs/ab/cd/<sha256>` storage and quota reservations are converted to used
 * bytes (deduplicated content is not charged twice).
 */
@Injectable()
export class MediaScanService {
  private readonly logger = new Logger(MediaScanService.name);
  private readonly isProduction: boolean;
  private readonly clamHost: string;
  private readonly clamPort: number;

  constructor(
    private readonly db: DatabaseService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly lifecycle: MediaLifecycleRegistry,
    config: ConfigService<Env, true>,
  ) {
    this.isProduction = config.get('NODE_ENV', { infer: true }) === 'production';
    this.clamHost = config.get('CLAMAV_HOST', { infer: true });
    this.clamPort = config.get('CLAMAV_PORT', { infer: true });
  }

  async scanUpload(institutionId: string, uploadId: string) {
    const upload = await this.db.withContext(institutionId, undefined, async (tx) => {
      await tx.execute(sql`select id from uploads where id = ${uploadId} for update`);
      const [row] = await tx.select().from(uploads).where(eq(uploads.id, uploadId)).limit(1);
      if (!row) throw new NotFoundException('Upload not found');
      if (row.status === 'clean' || row.status === 'infected' || row.status === 'rejected') {
        return row;
      }
      const [updated] = await tx
        .update(uploads)
        .set({ status: 'scanning', updatedAt: new Date() })
        .where(eq(uploads.id, uploadId))
        .returning();
      return updated;
    });
    if (upload.status === 'clean' || upload.status === 'infected' || upload.status === 'rejected') {
      return upload;
    }

    let outcome: ScanOutcome;
    try {
      const stream = await this.storage.driver.getStream(upload.storageKey);
      outcome = await this.scanStream(stream);
    } catch (error) {
      const note = `scanner_error: ${error instanceof Error ? error.message : String(error)}`.slice(0, 240);
      this.logger.warn(`Scan failed for upload ${uploadId}: ${note}`);
      return this.markQuarantined(institutionId, uploadId, note);
    }

    if (outcome.kind === 'unavailable') {
      return this.markQuarantined(institutionId, uploadId, outcome.note);
    }
    if (!outcome.clean) {
      return this.markInfected(institutionId, uploadId, outcome.note);
    }
    return this.promoteClean(institutionId, uploadId, outcome.note);
  }

  /** Re-runs promotion for an already-clean upload whose lifecycle hook failed. */
  async notifySettledIfClean(institutionId: string, uploadId: string): Promise<boolean> {
    const rows = await this.db.withContext(institutionId, undefined, (tx) =>
      tx.select().from(uploads).where(eq(uploads.id, uploadId)).limit(1),
    );
    const upload = rows[0];
    if (!upload || upload.status !== 'clean') return false;
    await this.lifecycle.notify({ phase: 'clean', institutionId, uploadId, upload });
    return true;
  }

  private async markQuarantined(institutionId: string, uploadId: string, note: string) {
    const upload = await this.db.withContext(institutionId, undefined, async (tx) => {
      await tx.execute(sql`select id from uploads where id = ${uploadId} for update`);
      const [row] = await tx.select().from(uploads).where(eq(uploads.id, uploadId)).limit(1);
      if (!row) throw new NotFoundException('Upload not found');
      if (row.status === 'clean' || row.status === 'infected' || row.status === 'rejected') {
        return row;
      }
      const [updated] = await tx
        .update(uploads)
        .set({ status: 'quarantined', scanNote: note, updatedAt: new Date() })
        .where(eq(uploads.id, uploadId))
        .returning();
      return updated;
    });
    if (upload.status === 'quarantined') {
      await this.lifecycle.notify({
        phase: 'quarantined',
        institutionId,
        uploadSessionId: upload.uploadSessionId,
        uploadId,
        upload,
        note,
      });
    }
    return upload;
  }

  private async markInfected(institutionId: string, uploadId: string, note: string) {
    const upload = await this.db.withContext(institutionId, undefined, async (tx) => {
      await tx.execute(sql`select id from uploads where id = ${uploadId} for update`);
      const [row] = await tx.select().from(uploads).where(eq(uploads.id, uploadId)).limit(1);
      if (!row) throw new NotFoundException('Upload not found');
      if (row.status === 'infected') return row;
      if (row.status === 'clean' || row.status === 'rejected') return row;
      await tx
        .update(uploads)
        .set({
          status: 'infected',
          scanNote: note,
          scannedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(uploads.id, uploadId));
      await this.releaseReservation(tx, institutionId, row.sizeBytes);
      await this.audit.record(
        {
          institutionId,
          actorUserId: null,
          action: 'media.upload_infected',
          entityType: 'upload',
          entityId: uploadId,
          metadata: { sha256: row.sha256, note, context: row.context },
        },
        tx,
      );
      // Immediate notification event for the uploader (a student for submission
      // uploads; Phase 8's notify worker delivers in-app/email from audit events).
      await this.audit.record(
        {
          institutionId,
          actorUserId: null,
          action: 'media.infected_notification',
          entityType: 'upload',
          entityId: uploadId,
          metadata: {
            recipientUserId: row.createdByUserId,
            context: row.context,
            immediate: true,
            infected: true,
          },
        },
        tx,
      );
      return { ...row, status: 'infected' as const, scanNote: note, scannedAt: new Date() };
    });
    // Infected content never stays in storage.
    await this.storage.driver.delete(upload.storageKey).catch((error: unknown) => {
      this.logger.warn(
        `Could not delete infected upload object ${upload.storageKey}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
    await this.lifecycle.notify({
      phase: 'infected',
      institutionId,
      uploadId,
      upload,
      note,
    });
    return upload;
  }

  private async promoteClean(institutionId: string, uploadId: string, note: string) {
    const blobKeyFor = (sha: string) => blobStorageKey(sha);
    const promoted = await this.db.withContext(institutionId, undefined, async (tx) => {
      await tx.execute(sql`select id from uploads where id = ${uploadId} for update`);
      const [row] = await tx.select().from(uploads).where(eq(uploads.id, uploadId)).limit(1);
      if (!row) throw new NotFoundException('Upload not found');
      if (row.status === 'clean') return row;
      if (row.status === 'infected' || row.status === 'rejected') return row;

      // Serialise promotion per content hash so dedupe + quota accounting are exact.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`${institutionId}:${row.sha256}`}))`,
      );
      const existing = await tx
        .select()
        .from(storageBlobs)
        .where(
          and(eq(storageBlobs.institutionId, institutionId), eq(storageBlobs.sha256, row.sha256)),
        )
        .limit(1);
      let blob = existing[0];
      let createdBlob = false;
      const targetKey = blobKeyFor(row.sha256);
      if (!blob) {
        const source = row.storageKey;
        if (await this.storage.driver.exists(source)) {
          try {
            await this.storage.driver.move(source, targetKey);
          } catch (error) {
            // A retried promotion may have already moved the object before a
            // previous transaction rolled back; accept an existing target.
            if (!(await this.storage.driver.exists(targetKey))) throw error;
          }
        } else if (!(await this.storage.driver.exists(targetKey))) {
          throw new Error(`Quarantine object missing for upload ${uploadId}`);
        }
        const [inserted] = await tx
          .insert(storageBlobs)
          .values({
            institutionId,
            sha256: row.sha256,
            sizeBytes: row.sizeBytes,
            mimeType: row.mimeType,
            storageKey: targetKey,
            refCount: 0,
            orphanedAt: new Date(),
          })
          .returning();
        blob = inserted;
        createdBlob = true;
      } else {
        // Same content already stored: quarantine copy is redundant.
        await this.storage.driver.delete(row.storageKey).catch(() => undefined);
      }

      const [updated] = await tx
        .update(uploads)
        .set({
          status: 'clean',
          blobId: blob.id,
          scanNote: note,
          scannedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(uploads.id, uploadId))
        .returning();

      await tx.execute(sql`
        update institutions
        set storage_used_bytes = storage_used_bytes + ${createdBlob ? row.sizeBytes : 0},
            storage_reserved_bytes = greatest(storage_reserved_bytes - ${row.sizeBytes}, 0),
            updated_at = now()
        where id = ${institutionId}
      `);
      await this.audit.record(
        {
          institutionId,
          actorUserId: null,
          action: 'media.upload_clean',
          entityType: 'upload',
          entityId: uploadId,
          metadata: {
            sha256: row.sha256,
            sizeBytes: row.sizeBytes,
            blobId: blob.id,
            deduplicated: !createdBlob,
            note,
          },
        },
        tx,
      );
      return updated;
    });
    if (promoted.status === 'clean') {
      await this.lifecycle.notify({
        phase: 'clean',
        institutionId,
        uploadId,
        upload: promoted,
        note,
      });
    }
    return promoted;
  }

  private async releaseReservation(tx: DatabaseTransaction, institutionId: string, bytes: number) {
    await tx.execute(sql`
      update institutions
      set storage_reserved_bytes = greatest(storage_reserved_bytes - ${bytes}, 0),
          updated_at = now()
      where id = ${institutionId}
    `);
  }

  // --- Scanner engines -------------------------------------------------------

  private async scanStream(stream: NodeJS.ReadableStream): Promise<ScanOutcome> {
    const connection = await this.tryConnectClamAv();
    if (connection) {
      const result = await this.scanWithClamAv(connection, stream);
      return { kind: 'result', ...result };
    }
    if (this.isProduction) {
      return { kind: 'unavailable', note: 'clamav_unavailable' };
    }
    const clean = await this.scanForEicar(stream);
    return {
      kind: 'result',
      clean,
      note: clean
        ? 'clamav unavailable; dev EICAR fallback clean'
        : 'dev EICAR fallback detected test signature',
    };
  }

  private tryConnectClamAv(): Promise<net.Socket | null> {
    return new Promise((resolve) => {
      const socket = net.createConnection({ host: this.clamHost, port: this.clamPort });
      const timer = setTimeout(() => {
        socket.destroy();
        resolve(null);
      }, 1500);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once('error', () => {
        clearTimeout(timer);
        socket.destroy();
        resolve(null);
      });
    });
  }

  private async scanWithClamAv(
    socket: net.Socket,
    stream: NodeJS.ReadableStream,
  ): Promise<{ clean: boolean; note: string }> {
    let response = '';
    socket.setTimeout(30_000, () => socket.destroy(new Error('ClamAV scan timed out')));
    socket.on('data', (chunk: Buffer) => {
      response += chunk.toString('ascii');
    });
    socket.write('zINSTREAM\0');
    try {
      for await (const raw of stream) {
        const chunk = asBuffer(raw);
        for (let offset = 0; offset < chunk.length; offset += 65_536) {
          const slice = chunk.subarray(offset, Math.min(offset + 65_536, chunk.length));
          const prefix = Buffer.alloc(4);
          prefix.writeUInt32BE(slice.length, 0);
          if (!socket.write(Buffer.concat([prefix, slice]))) {
            await once(socket, 'drain');
          }
        }
      }
      socket.write(Buffer.alloc(4));
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          socket.removeListener('error', onError);
          resolve();
        };
        const onError = (error: Error) => reject(error);
        socket.once('error', onError);
        socket.once('end', done);
        socket.once('close', done);
        // Some clamd versions keep the connection open after the response.
        const poll = setInterval(() => {
          if (/stream: .*(OK|FOUND)/.test(response)) {
            clearInterval(poll);
            done();
          }
        }, 25);
        socket.once('close', () => clearInterval(poll));
        socket.once('end', () => clearInterval(poll));
      });
    } finally {
      socket.destroy();
    }
    const text = response.replace(/\0/g, '').trim();
    if (/stream: OK/.test(text)) return { clean: true, note: `clamav: ${text}`.slice(0, 200) };
    const found = /stream: (.+) FOUND/.exec(text);
    if (found) return { clean: false, note: `infected: ${found[1]}`.slice(0, 200) };
    throw new Error(`Unexpected ClamAV response: ${text.slice(0, 120)}`);
  }

  /** Streaming EICAR check used only outside production when ClamAV is absent. */
  private async scanForEicar(stream: NodeJS.ReadableStream): Promise<boolean> {
    let tail: Buffer = Buffer.alloc(0);
    for await (const raw of stream) {
      const chunk = asBuffer(raw);
      const combined: Buffer = tail.length > 0 ? Buffer.concat([tail, chunk]) : chunk;
      if (combined.includes(EICAR)) return false;
      tail = Buffer.from(combined.subarray(Math.max(0, combined.length - (EICAR.length - 1))));
    }
    return true;
  }
}
