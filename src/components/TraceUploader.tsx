import { useCallback, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Upload, FileJson } from 'lucide-react'
import { readTrace } from '@/http/reader'
import type { TraceFile } from '@/http/format'

interface TraceUploaderProps {
  onLoaded: (trace: TraceFile) => void
  compact?: boolean
}

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'))
    reader.readAsText(file)
  })
}

export function TraceUploader({ onLoaded, compact = false }: TraceUploaderProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(
    async (name: string, text: Promise<string>) => {
      setBusy(true)
      setError(null)
      try {
        onLoaded(readTrace(await text, name))
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        setBusy(false)
      }
    },
    [onLoaded],
  )

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      setDragging(false)
      const file = e.dataTransfer.files[0]
      if (file) void load(file.name, readFileAsText(file))
    },
    [load],
  )

  const loadSample = useCallback(() => {
    void load(
      'sample-trace.jsonl',
      fetch(`${import.meta.env.BASE_URL}sample-trace.jsonl`).then((res) => {
        if (!res.ok) throw new Error(`Failed to fetch sample trace (${res.status})`)
        return res.text()
      }),
    )
  }, [load])

  const input = (
    <input
      ref={inputRef}
      type="file"
      accept=".jsonl,.ndjson,.json,.txt"
      className="hidden"
      onChange={(e) => {
        const file = e.target.files?.[0]
        if (file) void load(file.name, readFileAsText(file))
        e.target.value = ''
      }}
    />
  )

  if (compact) {
    return (
      <>
        {input}
        <Button
          variant="outline"
          size="sm"
          className="h-6 rounded-none px-2 text-[11px]"
          onClick={() => inputRef.current?.click()}
          disabled={busy}
        >
          <Upload className="size-3" />
          Open trace
        </Button>
        {error && (
          <span className="max-w-80 truncate font-mono text-[10px] text-red-600 dark:text-red-400" title={error}>
            {error}
          </span>
        )}
      </>
    )
  }

  return (
    <div className="w-full max-w-xl">
      {input}
      <div
        onDragOver={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        onClick={() => inputRef.current?.click()}
        className={`flex cursor-pointer flex-col items-center gap-2 border border-dashed px-6 py-10 text-center transition-colors ${dragging ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/40'}`}
      >
        <FileJson className="size-6 text-muted-foreground" />
        <div className="text-sm font-medium">Drop a Forge HTTP trace here</div>
        <div className="max-w-md text-xs text-muted-foreground">
          Record one with <code className="font-mono">http-trace.start</code> and{' '}
          <code className="font-mono">http-trace.stop</code> in Forge. The trace is read in your browser and never
          uploaded.
        </div>
        <div className="mt-1 flex gap-2">
          <Button size="sm" className="h-7 rounded-none text-xs" disabled={busy}>
            <Upload className="size-3" />
            Choose file
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-7 rounded-none text-xs"
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation()
              loadSample()
            }}
          >
            Load sample
          </Button>
        </div>
      </div>
      {error && (
        <div
          role="alert"
          className="mt-2 border border-red-200 bg-red-50/60 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
        >
          {error}
        </div>
      )}
    </div>
  )
}
