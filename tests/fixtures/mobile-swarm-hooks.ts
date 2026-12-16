export * from "./react-hooks.ts";

let focused = true;

export const useIsFocused = () => focused;

export function setFocused(next: boolean) {
  focused = next;
}
