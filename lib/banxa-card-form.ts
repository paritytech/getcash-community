// What Banxa's card form needs from the page. Its fields sit in its own shadow root, and their
// text is drawn in frames of the payment library: the page's style sheet reaches neither.

const FORM = "banxa-primer-checkout";
const FIELDS = '[slot="card-form-content"]';
const LAYOUT = `${FIELDS}{display:flex;flex-direction:column;gap:var(--primer-space-large)}`;

const formRoot = (host: Element): ShadowRoot | null => host.querySelector(FORM)?.shadowRoot ?? null;

/** Puts the fields of the mounted card form in a spaced column. Another form stays as it is. */
export function layOutCardFields(host: Element): void {
  const root = formRoot(host);
  if (root === null) return;
  const style = root.ownerDocument.createElement("style");
  style.textContent = LAYOUT;
  root.append(style);
}

/** Sends the theme's colours to the text of the fields: a field reads them only when it updates. */
export function repaintCardFields(host: Element): void {
  for (const field of formRoot(host)?.querySelectorAll(`${FIELDS} > *`) ?? []) {
    if ("requestUpdate" in field && typeof field.requestUpdate === "function") {
      field.requestUpdate();
    }
  }
}
