import { createContext, useContext } from "react";
import { Modal as NativeModal, type ModalProps } from "react-native";

export const Withheld = createContext(false);

export function Modal({ visible = true, ...props }: ModalProps) {
  const withheld = useContext(Withheld);
  return <NativeModal {...props} visible={visible && !withheld} />;
}
