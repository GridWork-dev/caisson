"use client";

import { useState } from "react";
import type { HTMLAttributes } from "react";

import { Icon } from "./icon";

import "./copy-field.css";

type CopyFieldValue =
  | {
      /** Public value displayed and copied. */
      value: string;
      secret?: false;
      getValue?: never;
    }
  | {
      secret: true;
      value?: never;
      /** Client-side callback invoked by the copy button to obtain the secret. */
      getValue: () => string | Promise<string>;
    };

export type CopyFieldProps = Omit<HTMLAttributes<HTMLDivElement>, "children"> &
  CopyFieldValue & {
    /** Accessible name for the field and copy button. */
    label: string;
    /** Render the value in the mono face. Default true. */
    mono?: boolean;
  };

/** Copy a public value or request a secret from a client callback at copy time. */
export function CopyField({
  value,
  getValue,
  label,
  mono = true,
  secret = false,
  className,
  ...rest
}: CopyFieldProps) {
  const [copied, setCopied] = useState(false);
  if (secret && (value !== undefined || typeof getValue !== "function")) {
    throw new Error(
      "CopyField secret mode requires a client-side getValue callback instead of a value prop.",
    );
  }

  const copy = async () => {
    try {
      const nextValue = secret ? getValue!() : value;
      const copyValue =
        typeof nextValue === "string" ? nextValue : await nextValue;
      if (typeof copyValue !== "string") return;
      await navigator.clipboard.writeText(copyValue);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard blocked (insecure context / denied permission) — leave the value selectable so
      // the user can copy manually; no confirmation flash.
    }
  };

  return (
    <div
      className={className ? `cs-copy ${className}` : "cs-copy"}
      data-mono={mono ? "" : undefined}
      {...rest}
    >
      {secret ? (
        <span className="cs-copy__value" aria-hidden="true">
          ••••••••
        </span>
      ) : (
        <input
          className="cs-copy__value"
          type="text"
          value={value}
          readOnly
          aria-label={label}
        />
      )}
      <button
        type="button"
        className="cs-copy__button"
        aria-label={copied ? `${label} copied` : `Copy ${label}`}
        data-copied={copied ? "" : undefined}
        onClick={copy}
      >
        <Icon name={copied ? "check" : "file-check"} />
        <span className="cs-copy__label">{copied ? "Copied" : "Copy"}</span>
      </button>
      <span className="cs-copy__live" role="status">
        {copied ? `${label} copied to clipboard` : ""}
      </span>
    </div>
  );
}
