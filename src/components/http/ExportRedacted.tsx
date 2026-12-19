import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { ShieldCheck, X } from 'lucide-react'
import type { TraceFile } from '@/http/format'
import { KEPT_SUMMARY, redactedFileName, redactTrace } from '@/http/redact'

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/x-ndjson' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** "Export redacted", with a warning to check the copy before sharing it. */
export function ExportRedacted({ trace }: { trace: TraceFile }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="outline" size="sm" className="h-6 rounded-none px-2 text-[11px]" onClick={() => setOpen(true)}>
        <ShieldCheck className="size-3" />
        Export redacted
      </Button>
      {open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="export-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => setOpen(false)}
        >
          <div
            className="w-full max-w-lg border border-border bg-background p-4 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-2 flex items-center">
              <h2 id="export-title" className="text-sm font-semibold">
                Export a redacted copy
              </h2>
              <Button
                variant="ghost"
                size="icon"
                className="ml-auto size-6 rounded-none"
                onClick={() => setOpen(false)}
                aria-label="Close"
              >
                <X className="size-3" />
              </Button>
            </div>
            <div className="space-y-2 text-xs">
              <p>
                The copy replaces message text, system prompts, tool definitions, tool inputs and outputs, the bodies of
                non-model calls, error messages, query values, header values and the machine id. Replacements are{' '}
                <code className="font-mono">x</code>s of the same length, so sizes still line up.
              </p>
              <div>
                <div className="mb-0.5 font-semibold">Kept</div>
                <ul className="list-disc space-y-0.5 pl-4">
                  {KEPT_SUMMARY.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </div>
              <p className="border border-amber-300 bg-amber-50/60 px-2 py-1 text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                Check the file before sharing it. Host names, endpoint paths, model and tool names, and anything a
                provider puts in a kept field can still say more than you intend.
              </p>
            </div>
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="outline" size="sm" className="h-7 rounded-none text-xs" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button
                size="sm"
                className="h-7 rounded-none text-xs"
                onClick={() => {
                  download(redactedFileName(trace.fileName), redactTrace(trace))
                  setOpen(false)
                }}
              >
                Download {redactedFileName(trace.fileName)}
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
