import { createContext, useContext } from "react";

export const ShellUI = createContext<{ openDrawer: () => void }>({
  openDrawer: () => {},
});

export function useOpenDrawer(): () => void {
  return useContext(ShellUI).openDrawer;
}
