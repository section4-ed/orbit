import { useEffect, useMemo, useState } from 'react'
import type { NativeProject } from '../../shared/linkedWork'
import { projectUrl, type LinkAPI } from './directory'

export function projectLabel(project: NativeProject, choices: { id: string; name: string }[]) {
  if (!choices.some(other => other.id !== project.id && other.name === project.name)) return project.name
  const workspace = project.linearUrl?.split('/')[3]
  return [project.name, workspace, project.id.slice(-8)].filter(Boolean).join(' · ')
}

export function useProjectSearch(search: LinkAPI['projectList'], query: string, revision = 0) {
  const request = useMemo(() => search && query ? { search, query } : null, [search, query, revision])
  const [result, setResult] = useState<{ request: typeof request; projects: NativeProject[]; failed?: true }>()
  useEffect(() => {
    if (!request) return
    let current = true
    const timer = setTimeout(() => {
      void request.search(request.query).then(projects => {
        if (!current) return
        setResult({ request, projects: projects.filter(project => projectUrl(project.id) === project.url)
          .map(project => ({ ...project, name: projectLabel(project, projects) })) })
      }, () => {
        if (current) setResult({ request, projects: [], failed: true })
      })
    }, 150)
    return () => { current = false; clearTimeout(timer) }
  }, [request])
  const answer = request && result?.request === request ? result : undefined
  return { projects: answer?.projects, failed: answer?.failed, pending: !!request && !answer }
}
