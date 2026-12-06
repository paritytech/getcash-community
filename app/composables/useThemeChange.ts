// Runs a callback when the rendered theme changes: the data-theme attribute (set by setTheme,
// so by the host too), or the OS preference while no attribute is set.
import { onMounted, onUnmounted } from "vue";

export function useThemeChange(onChange: () => void): void {
  let stop: (() => void) | undefined;

  onMounted(() => {
    const observer = new MutationObserver(onChange);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    const system = matchMedia("(prefers-color-scheme: dark)");
    system.addEventListener("change", onChange);
    stop = () => {
      observer.disconnect();
      system.removeEventListener("change", onChange);
    };
  });

  onUnmounted(() => stop?.());
}
