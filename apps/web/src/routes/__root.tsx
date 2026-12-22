import { HeadContent, Scripts, createRootRoute } from '@tanstack/react-router'

import { ImpersonationBanner } from '../components/impersonation-banner'
import appCss from '../styles.css?url'

export const Route = createRootRoute({
  head: () => ({
    meta: [
      {
        charSet: 'utf-8',
      },
      {
        name: 'viewport',
        content: 'width=device-width, initial-scale=1',
      },
      {
        title: 'LearnLoop — Learning & Assessment Platform',
      },
      {
        name: 'description',
        content:
          'Multi-tenant learning and assessment platform for coaching centers and schools: adaptive lectures, AI tutor, assignments, exams, attendance, fees and parent communication.',
      },
    ],
    links: [
      {
        rel: 'stylesheet',
        href: appCss,
      },
    ],
  }),
  shellComponent: RootDocument,
})

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <ImpersonationBanner />
        {children}

        <Scripts />
      </body>
    </html>
  )
}
