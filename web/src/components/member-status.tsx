"use client";

import type { Member } from "@/domain";
import { useI18n } from "@/i18n/provider";
import { StatusBadge } from "./ui";

export function MemberStatus({ member }: { member: Member }) {
  const { t } = useI18n();
  if (member.online === true) return <StatusBadge tone="online" dot>{t("status.online")}</StatusBadge>;
  if (member.online === false) return <StatusBadge tone="offline" dot>{t("status.offline")}</StatusBadge>;
  return <StatusBadge tone="unknown" dot>{t("status.unknown")}</StatusBadge>;
}
