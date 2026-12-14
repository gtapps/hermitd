import { renderTemplate } from './render-template';

export const REPORT_SLOT = '{{REPORT_PROTOCOL}}';

export function selectHelperTransport(template: string, transport: 'local' | 'cloud'): string {
  return template.replace(/^<!-- helper:(local|cloud) -->\n([\s\S]*?)^<!-- \/helper:\1 -->\n/gm,
    (_block, variant, text) => variant === transport ? text : '');
}

/**
 * The shipped helper prompt with the report protocol (`prompts/helper-report.md`) in its slot.
 * The protocol is a contract the agent's prompt hook reads, so it is rendered from the plugin
 * even when the rest of the prompt is the operator's own (see withReportProtocol).
 */
export function renderHelperPrompt(
  template: string, transport: 'local' | 'cloud', vars: Record<string, string>, reportTemplate: string,
): string {
  const protocol = renderReportProtocol(reportTemplate, transport, vars);
  return renderTemplate(selectHelperTransport(template, transport), { ...vars, REPORT_PROTOCOL: protocol });
}

/** An operator's helper prompt with the rendered protocol in its slot, or appended when it has none. */
export function withReportProtocol(prompt: string, protocol: string): string {
  return prompt.includes(REPORT_SLOT)
    ? prompt.replaceAll(REPORT_SLOT, () => protocol)
    : `${prompt.trimEnd()}\n\n${protocol}\n`;
}

/** The report protocol alone, rendered for one transport. */
export function renderReportProtocol(reportTemplate: string, transport: 'local' | 'cloud', vars: Record<string, string>): string {
  return renderTemplate(selectHelperTransport(reportTemplate, transport), vars).trimEnd();
}
