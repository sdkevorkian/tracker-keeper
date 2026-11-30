// Which page the app shows, kept in the URL's hash so a reload or the back button
// keeps the stitcher where they were. A hash needs no server rewrites, which GitHub Pages lacks.
import { useSyncExternalStore } from 'react'

export type Route =
  | { page: 'your charts' }
  | { page: 'chart'; chartId: string }
  | { page: 'project'; projectId: string }
  | { page: 'backup' }

export const yourChartsHref = '#/'

export const backupHref = '#/backup'

export function chartHref(chartId: string) {
  return `#/charts/${encodeURIComponent(chartId)}`
}

export function projectHref(projectId: string) {
  return `#/projects/${encodeURIComponent(projectId)}`
}

function routeOf(hash: string): Route {
  if (hash === backupHref) return { page: 'backup' }
  const chart = /^#\/charts\/([^/]+)$/.exec(hash)
  if (chart) return { page: 'chart', chartId: decodeURIComponent(chart[1]) }
  const project = /^#\/projects\/([^/]+)$/.exec(hash)
  if (project) return { page: 'project', projectId: decodeURIComponent(project[1]) }
  return { page: 'your charts' }
}

function subscribe(listener: () => void) {
  window.addEventListener('hashchange', listener)
  return () => window.removeEventListener('hashchange', listener)
}

/** The page the URL names, updated as it changes. */
export function useRoute(): Route {
  return routeOf(useSyncExternalStore(subscribe, () => window.location.hash))
}

export function goTo(href: string) {
  window.location.hash = href
}
