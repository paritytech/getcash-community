// What Banxa's card form needs from the page. Its fields sit in its own shadow root, and their
// text is drawn in frames of the payment library: the page's style sheet reaches neither.

const FORM = "banxa-primer-checkout";
const FIELDS = '[slot="card-form-content"]';
const LAYOUT = `${FIELDS}{display:flex;flex-direction:column;gap:var(--primer-space-large)}`;
/** In the flow, the spinner of the button moves its label off the centre. */
const SPINNER = "primer-spinner{position:absolute;inset-block:0;left:var(--primer-space-large)}";

const formRoot = (host: Element): ShadowRoot | null => host.querySelector(FORM)?.shadowRoot ?? null;

function addStyle(root: ShadowRoot | null | undefined, css: string): void {
  if (!root) return;
  const style = root.ownerDocument.createElement("style");
  style.textContent = css;
  root.append(style);
}

/**
 * Puts the fields of the mounted card form in a spaced column, and keeps the label of its button
 * in the centre while it loads. Another form stays as it is.
 */
export function layOutCardFields(host: Element): void {
  const root = formRoot(host);
  addStyle(root, LAYOUT);
  const submit = root?.querySelector("primer-card-form-submit")?.shadowRoot;
  addStyle(submit?.querySelector("primer-button")?.shadowRoot, SPINNER);
}

/** Sends the theme's colours to the text of the fields: a field reads them only when it updates. */
export function repaintCardFields(host: Element): void {
  for (const field of formRoot(host)?.querySelectorAll(`${FIELDS} > *`) ?? []) {
    if ("requestUpdate" in field && typeof field.requestUpdate === "function") {
      field.requestUpdate();
    }
  }
}
