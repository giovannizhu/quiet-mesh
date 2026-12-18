"use client";

import { WarningTriangle } from "iconoir-react";
import { messages } from "@/i18n/messages";
import { useResource } from "./use-resource";
import { usePortalApi } from "./api-provider";

// Shown on every page while the Docker deployment runs with INSECURE_HTTP=true. Both languages
// are always shown, whatever the UI language, so nobody misses it.
export function InsecureHttpBanner() {
  const api = usePortalApi();
  const { data: info } = useResource(() => api.deploymentInfo(), [api]);

  if (!info?.insecureHttp) return null;
  return (
    <div className="insecure-banner" role="status">
      <WarningTriangle width={18} height={18} aria-hidden="true" />
      <p>
        <span lang="zh-CN">{messages["zh-CN"]["insecure.banner"]}</span>
        <span lang="en">{messages.en["insecure.banner"]}</span>
      </p>
    </div>
  );
}
