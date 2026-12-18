"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { NavArrowRight, Refresh, WarningTriangle } from "iconoir-react";
import { ApiError, type PublicNetwork } from "@/domain/types";
import { accessHref, networkHref } from "@/domain/routes";
import { normalizeNetworkId } from "@/domain/validation";
import { useI18n } from "@/i18n/provider";
import { PortalPage } from "./portal-shell";
import { Button, Skeleton } from "./ui";
import { usePortalApi } from "./api-provider";

export function PublicNetworkList({ networks }: { networks: PublicNetwork[] }) {
  const { t } = useI18n();
  if (networks.length === 0) return <p className="directory-empty">{t("directory.empty")}</p>;

  return (
    <ul className="directory-list">
      {networks.map((network) => (
        <li key={network.publicRef}>
          <Link className="directory-row" href={accessHref(network.publicRef)}>
            <span>
              <span className="directory-label">{t("app.network")}</span>
              <span className="directory-id mono">{network.maskedNetworkId}</span>
            </span>
            <span className="directory-enter">
              <span>{t("directory.open")}</span>
              <NavArrowRight width={18} height={18} aria-hidden="true" />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function isDirectoryDisabled(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.code === "public_directory_disabled";
}

// With PUBLIC_DIRECTORY off (the Docker default) the home page lists nothing: a Member enters the
// Network ID they were given and signs in with that Network's password.
function NetworkSignIn() {
  const { t } = useI18n();
  const [networkId, setNetworkId] = useState("");
  const [invalid, setInvalid] = useState(false);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalized = normalizeNetworkId(networkId);
    if (!normalized) {
      setInvalid(true);
      return;
    }
    window.location.assign(networkHref(normalized));
  };

  return (
    <>
      <section className="directory-hero">
        <h1 className="directory-title" id="directory-title">{t("signIn.title")}</h1>
        <p className="directory-description">{t("signIn.description")}</p>
      </section>
      <section className="surface directory-surface">
        <form className="login-form" onSubmit={submit} noValidate>
          {invalid ? (
            <div className="login-error" id="sign-in-error" role="alert">
              <WarningTriangle width={18} height={18} aria-hidden="true" />
              <span>{t("error.networkIdInvalid")}</span>
            </div>
          ) : null}
          <div className="field">
            <label className="field-label" htmlFor="sign-in-network-id">{t("signIn.networkId")}</label>
            <input
              className="input mono"
              id="sign-in-network-id"
              name="networkId"
              value={networkId}
              onChange={(event) => {
                setNetworkId(event.target.value);
                setInvalid(false);
              }}
              autoComplete="off"
              spellCheck={false}
              required
              aria-invalid={invalid}
              aria-describedby={invalid ? "sign-in-error sign-in-hint" : "sign-in-hint"}
              data-autofocus
            />
            <p className="field-hint" id="sign-in-hint">{t("signIn.networkIdHint")}</p>
          </div>
          <Button className="login-submit" variant="primary" type="submit">{t("signIn.submit")}</Button>
        </form>
      </section>
    </>
  );
}

export function PublicDirectoryScreen() {
  const { t } = useI18n();
  const api = usePortalApi();
  const [networks, setNetworks] = useState<PublicNetwork[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [disabled, setDisabled] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const directory = await api.publicNetworks();
      setNetworks(directory.networks);
    } catch {
      setFailed(true);
    }
  }, [api]);

  useEffect(() => {
    let active = true;
    void api.publicNetworks()
      .then((directory) => {
        if (active) setNetworks(directory.networks);
      })
      .catch((reason: unknown) => {
        if (!active) return;
        if (isDirectoryDisabled(reason)) setDisabled(true);
        else setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [api]);

  return (
    <PortalPage
      labelledBy="directory-title"
      action={<Link className="quiet-link" href="/admin/login/">{t("app.admin")}</Link>}
    >
      {disabled ? <NetworkSignIn /> : (
        <>
          <section className="directory-hero">
            <h1 className="directory-title" id="directory-title">{t("directory.title")}</h1>
            <p className="directory-description">{t("directory.description")}</p>
          </section>

          <section className="surface directory-surface" aria-busy={networks === null && !failed}>
            {failed ? (
              <div className="directory-error" role="alert">
                <p>{t("directory.error")}</p>
                <Button variant="secondary" onClick={() => void load()}>
                  <Refresh width={17} height={17} aria-hidden="true" />
                  {t("common.retry")}
                </Button>
              </div>
            ) : networks === null ? (
              <div className="directory-skeleton" aria-label={t("directory.loading")}>
                <Skeleton height={58} />
                <Skeleton height={58} />
              </div>
            ) : (
              <PublicNetworkList networks={networks} />
            )}
          </section>
        </>
      )}
    </PortalPage>
  );
}
