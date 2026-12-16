export type SpecialKeyName =
  | "enter"
  | "tab"
  | "backspace"
  | "delete"
  | "escape"
  | "space"
  | "up"
  | "down"
  | "left"
  | "right"
  | "home"
  | "end"
  | "pageup"
  | "pagedown"
  | "insert"
  | "f1"
  | "f2"
  | "f3"
  | "f4"
  | "f5"
  | "f6"
  | "f7"
  | "f8"
  | "f9"
  | "f10"
  | "f11"
  | "f12";

export type KeyName = SpecialKeyName | (string & {});

export interface KeyModifiers {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
}

export type KeyProtocol = "kitty" | "modifyOtherKeys" | "legacy";

export interface KeyEvent {
  type: "key";
  name: KeyName;
  text?: string;
  modifiers: KeyModifiers;
  protocol: KeyProtocol;
  raw: string;
}

export type MouseButton =
  | "left"
  | "middle"
  | "right"
  | "none"
  | "wheel-up"
  | "wheel-down"
  | "wheel-left"
  | "wheel-right";

export type MouseAction = "press" | "release" | "drag" | "move" | "wheel";

export interface MouseEvent {
  type: "mouse";
  action: MouseAction;
  button: MouseButton;
  x: number;
  y: number;
  modifiers: KeyModifiers;
  raw: string;
}

export interface PasteEvent {
  type: "paste";
  text: string;
  raw: string;
}

export interface FocusEvent {
  type: "focus";
  focused: boolean;
  raw: string;
}

export type InputEvent = KeyEvent | MouseEvent | PasteEvent | FocusEvent;

export type FocusMode = "navigation" | "composer";
