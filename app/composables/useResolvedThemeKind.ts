// The resolved theme KIND ('light' | 'dark') as a reactive value, for JS that must
// branch on it — third-party widgets taking a light/dark prop (vue-sonner's Toaster).
// The visual layer never needs this: semantic tokens re-theme through CSS alone.
import { onMounted, readonly, ref, type Ref } from "vue";
import { DARK_THEMES, resolveTheme } from "../theme/theme";
import { useThemeChange } from "./useThemeChange";

export function useResolvedThemeKind(): Readonly<Ref<"light" | "dark">> {
  // Berlin Night is the product default (the anti-flash script pins it), so the
  // pre-mount value is dark.
  const kind = ref<"light" | "dark">("dark");

  function update() {
    const theme = document.documentElement.getAttribute("data-theme") ?? resolveTheme("system");
    kind.value = (DARK_THEMES as readonly string[]).includes(theme) ? "dark" : "light";
  }

  onMounted(update);
  useThemeChange(update);

  return readonly(kind);
}
