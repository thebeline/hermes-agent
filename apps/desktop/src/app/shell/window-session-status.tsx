import { useStore } from '@nanostores/react'

import { useI18n } from '@/i18n'
import { $windowSessionStatus } from '@/store/session-dot-state'

export function useWindowSessionStatus() {
  const { t } = useI18n()
  const { state, unread } = useStore($windowSessionStatus)
  const statuses = {
    'needs-input': ['bg-(--portal-sidebar-amber)', t.sidebar.row.needsInput],
    working: ['bg-(--portal-text-brand)', t.sidebar.row.statusWorking],
    unread: ['bg-(--portal-text-primary)', t.titlebar.unreadSessions(unread)]
  } as const

  return (
    state && {
      label: statuses[state][1],
      dot: (
        <span
          aria-hidden="true"
          className={`size-1.5 rounded-full ${statuses[state][0]}`}
          data-slot="portal-compact-nav-status"
          data-state={state}
          key={state}
        />
      )
    }
  )
}
