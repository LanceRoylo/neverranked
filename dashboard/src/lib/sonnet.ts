/**
 * sonnet.ts: the one place the generation Sonnet is named.
 *
 * Anthropic retired claude-sonnet-4-5 on 2026-11-30. Every request to it
 * returns 404 not_found_error, and eleven call sites still named it, the
 * monthly memo writer among them: the 2026-12-02 run drafted no memos and
 * nothing said why for two days. Its replacement is claude-sonnet-5-5.
 *
 * Two request differences that 400 on Sonnet 5.5 and did not on Sonnet 4.5:
 *   - temperature (and top_p / top_k) at a non-default value. Every call site
 *     sent one, so each now leaves it out.
 *   - thinking: {type: "disabled"}. Sonnet 4.5 never thought unless asked, so
 *     these calls keep that with {type: "between_tools"}, Sonnet 5.5's
 *     no-thinking setting: no extended thinking, so max_tokens stays the
 *     reply's budget as it was. It needs effort high or below (the default
 *     is high) and accepts no other field inside `thinking`.
 *
 * A response can begin with a non-text block, so read text by block type
 * with responseText(), never content[0].
 */

export const SONNET_MODEL = "claude-sonnet-5-5";

/** Sonnet 5.5's no-thinking setting. Never send it to another model: only
 *  Sonnet 5.5 accepts it. */
export const SONNET_NO_THINKING = { type: "between_tools" } as const;

interface MessageJson {
  content?: Array<{ type: string; text?: string }>;
  stop_reason?: string | null;
}

/** All text blocks of a response, joined. A refusal returns "" and is logged,
 *  which callers already treat as an empty or unparseable reply. */
export function responseText(json: MessageJson, where = "sonnet"): string {
  if (json.stop_reason === "refusal") {
    console.log(`[${where}] model declined the request (stop_reason refusal)`);
    return "";
  }
  return (json.content ?? [])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
}
