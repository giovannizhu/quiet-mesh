"use client";

import type { ReactNode } from "react";
import { BrandMark } from "./brand";
import { HeaderControls } from "./header-controls";

export function PortalHeader({ action }: { action?: ReactNode }) {
  return (
    <header className="topbar portal-header">
      <div className="portal-width topbar-inner">
        <div className="brand-cluster">
          <BrandMark />
          <p className="brand-name">Quiet Mesh</p>
          <p className="brand-context">静域</p>
        </div>
        <div className="portal-header-actions">
          {action}
          {action ? <span className="topbar-divider" aria-hidden="true" /> : null}
          <HeaderControls />
        </div>
      </div>
    </header>
  );
}

export function PortalPage({
  children,
  action,
  labelledBy,
}: {
  children: ReactNode;
  action?: ReactNode;
  labelledBy?: string;
}) {
  return (
    <div className="login-shell portal-shell">
      <PortalHeader action={action} />
      <main className="portal-main" aria-labelledby={labelledBy}>
        {children}
      </main>
    </div>
  );
}
