import { DataClientProvider, RunsList, RunDetail, GatesInbox } from '@smartmemory/stratum-ui'
import { useState } from 'react'

async function request(path, options) {
  const response = await fetch('/api/proxy/' + path, options)
  const data = await response.json()
  if (!response.ok && data?.ok !== false) throw new Error(data?.error?.message || response.statusText)
  return data
}

const client = {
  listRuns: () => request('runs'),
  getRun: id => request('runs/' + encodeURIComponent(id)),
  listGates: () => request('gates'),
  resolveGate: ({ runId, stepId, action, gateToken, note }) =>
    request(['gates', runId, stepId, action].map(encodeURIComponent).join('/'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gateToken, note }),
    }),
}

export default function Home() {
  const [selectedRunId, setSelectedRunId] = useState(null)

  return (
    <DataClientProvider client={client}>
      <main style={{ fontFamily: 'sans-serif', padding: '2rem', maxWidth: '960px', margin: '0 auto' }}>
        <h1>Stratum Dashboard</h1>
        {selectedRunId ? (
          <RunDetail runId={selectedRunId} onBack={() => setSelectedRunId(null)} />
        ) : (
          <>
            <GatesInbox onOpenRun={setSelectedRunId} />
            <RunsList onOpenRun={setSelectedRunId} />
          </>
        )}
      </main>
    </DataClientProvider>
  )
}
