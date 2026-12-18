// The MCP tool catalog: names, argument schemas and annotations. Every word an agent reads comes from messages.mjs,
// which the skill's author owns. A missing text falls back to a plain line, and the tests catch it.
import * as messages from './messages.mjs';

const str = { type: 'string' };
const bool = { type: 'boolean' };
const tab = { type: 'string', pattern: '^t?\\d+$' };
const ref = { type: 'string', pattern: '^(f\\d+)?e\\d+$' }; // e14, or f3e14 for an element inside a frame

// readOnly: reads and changes nothing. openWorld: reaches the web.
const specs = {
  list_tabs: { args: {}, readOnly: true },
  open_tab: { args: { url: str, new_window: bool, focus: bool, where: { type: 'string', enum: ['agents'] }, keep: bool }, required: ['url'], openWorld: true },
  close_tab: { args: { tab, user_tab: bool }, required: ['tab'], destructive: true },
  keep_tab: { args: { tab }, required: ['tab'], idempotent: true },
  focus_tab: { args: { tab }, required: ['tab'], idempotent: true },
  navigate: { args: { tab, url: str, action: { type: 'string', enum: ['back', 'forward', 'reload'] } }, required: ['tab'], openWorld: true },
  read_page: { args: { tab, mode: { type: 'string', enum: ['snapshot', 'text'] }, scope: ref, max_chars: { type: 'integer', minimum: 200 } }, required: ['tab'], readOnly: true },
  find: { args: { tab, query: str }, required: ['tab', 'query'], readOnly: true },
  click: { args: { tab, ref, real: bool, confirm_dialogs: bool }, required: ['tab', 'ref'], openWorld: true },
  fill: {
    args: {
      tab,
      fields: {
        type: 'array', minItems: 1,
        items: { type: 'object', properties: { ref, value: { type: ['string', 'boolean', 'number'] } }, required: ['ref', 'value'], additionalProperties: false },
      },
    },
    required: ['tab', 'fields'], openWorld: true,
  },
  press_key: { args: { tab, key: str, ref, confirm_dialogs: bool }, required: ['tab', 'key'], openWorld: true },
  scroll: { args: { tab, ref, direction: { type: 'string', enum: ['down', 'up', 'left', 'right', 'top', 'bottom'] } }, required: ['tab'], readOnly: true },
  screenshot: { args: { tab, path: str }, required: ['tab'] },
  wait_for: {
    args: {
      tab, text: str, text_gone: str, url: str, title_changes: bool, any_change: bool, ref, ref_gone: ref,
      timeout_s: { type: 'integer', minimum: 1, maximum: 50 }, watch: str,
    },
    readOnly: true,
  },
  download: { args: { tab, ref, url: str, folder: str, filename: str }, required: ['tab'], openWorld: true },
  upload: { args: { tab, ref, paths: { type: 'array', items: str, minItems: 1 }, drop: bool }, required: ['tab', 'paths'], openWorld: true },
  sign_in_with_saved_login: { args: { tab, ref, account: str }, required: ['tab', 'ref', 'account'], openWorld: true },
  browser_prompts: { args: { action: { type: 'string', enum: ['list', 'press'] }, id: { type: 'integer' }, title: str, button: str }, required: ['action'] },
  status: { args: {}, readOnly: true },
};

export const toolNames = Object.keys(specs);
export const readOnlyTools = new Set(toolNames.filter(name => specs[name].readOnly));

function argText(tool, arg) {
  return messages.tools?.[tool]?.args?.[arg];
}

export function toolList() {
  return toolNames.map(name => {
    const spec = specs[name];
    const text = messages.tools?.[name] ?? {};
    const properties = Object.fromEntries(Object.entries(spec.args).map(([arg, schema]) => {
      const description = argText(name, arg);
      const withText = description ? { ...schema, description } : { ...schema };
      if (arg === 'fields' && withText.items) {
        withText.items = {
          ...withText.items,
          properties: Object.fromEntries(Object.entries(withText.items.properties).map(([key, s]) => {
            const d = argText(name, key);
            return [key, d ? { ...s, description: d } : s];
          })),
        };
      }
      return [arg, withText];
    }));
    return {
      name,
      title: text.title ?? name,
      description: text.description ?? `${name.replaceAll('_', ' ')} in the user's Chrome.`,
      inputSchema: { type: 'object', properties, ...(spec.required ? { required: spec.required } : {}), additionalProperties: false },
      annotations: {
        title: text.title ?? name,
        readOnlyHint: Boolean(spec.readOnly),
        destructiveHint: Boolean(spec.destructive),
        idempotentHint: Boolean(spec.idempotent || spec.readOnly),
        openWorldHint: Boolean(spec.openWorld),
      },
    };
  });
}

export function schemaOf(name) { return specs[name]; }
