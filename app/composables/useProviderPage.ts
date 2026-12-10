// A provider's page, opened outside the app for whichever flow owns it: the flow says which page,
// and reads back whether an opening is under way and why the last one failed.

import { ref } from "vue";
import {
  openProviderPage,
  ProviderPageError,
  type ProviderPageFailure,
} from "~~/lib/provider-page";

export function useProviderPage(url: () => string | null) {
  const opening = ref(false);
  const failure = ref<ProviderPageFailure | null>(null);

  async function open(): Promise<void> {
    const target = url();
    if (target === null || opening.value) return;
    opening.value = true;
    failure.value = null;
    try {
      await openProviderPage(target);
    } catch (error: unknown) {
      failure.value = error instanceof ProviderPageError ? error.kind : "unavailable";
    } finally {
      opening.value = false;
    }
  }

  return { opening, failure, open };
}
