import type { AgentIssue } from "../_shared/supabase.ts";
import type { Email } from "../_shared/email.ts";

/** An AI agent whose provider fails it, on its own key (agents.issue). */
export function agentEmail(
  org: string,
  { id, name, issue }: { id: string; name: string; issue: AgentIssue },
  appUrl: string,
): Omit<Email, "to"> {
  return {
    subject: `Your AI agent "${name}" isn't answering`,
    lines: [
      `${org}'s AI agent "${name}" couldn't answer the last ${issue.failures} messages it got, because its AI provider returned an error:`,
      `"${issue.error}"`,
      "The agent uses your own API key, so the fix is in your account at that provider: check its credits, the key and the model.",
      "Whoever wrote in the meantime got no answer from the agent. It tries again with each new message.",
    ],
    action: { label: "Open the agent", url: `${appUrl}/agents/${id}` },
  };
}
