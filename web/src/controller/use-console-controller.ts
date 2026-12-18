"use client";

import { useEffect, useSyncExternalStore } from "react";
import type { ConsoleController, ConsoleControllerState } from "./console-controller";

export function useConsoleController(controller: ConsoleController): ConsoleControllerState {
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  return useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
}
