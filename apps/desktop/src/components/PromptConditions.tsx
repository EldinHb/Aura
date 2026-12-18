import { useEffect, useState } from "react";
import type { PromptContext, RenderedPrompt } from "../gen";
import type { RpcClient } from "../lib/rpc";

/** Whether `text` has conditional blocks (or stray block tags) to evaluate. */
export const hasBlocks = (text: string) => /\{\{[#/]/.test(text);

/** The contexts the Prompts tab previews a prompt in. */
export const PREVIEW_CONTEXTS: { id: string; label: string; context: Omit<PromptContext, "agent"> }[] = [
  { id: "plain", label: "Plain session", context: { orchestrator: false, worker: false, feature_owner: false, load_balancer: false } },
  { id: "orchestrator", label: "Orchestrator", context: { orchestrator: true, worker: false, feature_owner: false, load_balancer: false } },
  { id: "orchestrator-lb", label: "Orchestrator with load balancer", context: { orchestrator: true, worker: false, feature_owner: false, load_balancer: true } },
  { id: "worker", label: "Worker", context: { orchestrator: false, worker: true, feature_owner: false, load_balancer: false } },
];

/**
 * `text` with its conditional blocks evaluated by the daemon for `context`,
 * a moment after typing stops. `null` while the text has no blocks, so plain
 * prompts cost no calls.
 */
export function useRenderedPrompt(client: RpcClient | null, text: string, context: PromptContext): RenderedPrompt | null {
  const [rendered, setRendered] = useState<RenderedPrompt | null>(null);
  const blocks = hasBlocks(text);
  const key = JSON.stringify(context);
  useEffect(() => {
    if (!client || !blocks) {
      setRendered(null);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      client.renderPrompt(text, JSON.parse(key) as PromptContext).then(
        (r) => live && setRendered(r),
        (e) => live && setRendered({ text, warnings: [`Could not check the conditions: ${e instanceof Error ? e.message : String(e)}`] }),
      );
    }, 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [client, text, blocks, key]);
  return rendered;
}

/** What is wrong with a prompt's blocks, and, given a `previewLabel`, the prompt as that context gets it. */
export function PromptChecks({ rendered, previewLabel }: { rendered: RenderedPrompt | null; previewLabel?: string }) {
  if (!rendered) return null;
  return (
    <>
      {rendered.warnings.length > 0 && (
        <ul className="prompt-warnings" role="status">
          {rendered.warnings.map((w) => <li key={w}>{w}</li>)}
        </ul>
      )}
      {previewLabel && (
        <details className="prompt-effective" data-hint>
          <summary>Preview · {previewLabel}</summary>
          <pre>{rendered.text.trim() || "Nothing: this prompt adds no text here"}</pre>
        </details>
      )}
    </>
  );
}
