import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Select } from "@base-ui/react/select";
import { Switch } from "@base-ui/react/switch";

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  meta?: string;
}

export function IconCheck({ size = 11 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M3.5 8.5l3 3 6-6.5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconChevron({ size = 11 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M4.5 6.25L8 9.75l3.5-3.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * Native macOS-style trigger-anchored translucent popover menu backed by Base UI Select.
 * Provides keyboard navigation, typeahead, focus restoration, and collision-aware portaling.
 */
export function NativeSelect<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: Array<SelectOption<T>>;
  onChange: (next: T) => void;
  ariaLabel: string;
}) {
  const current = options.find((o) => o.value === value) ?? options[0];

  return (
    <div className="native-select-wrap">
      <Select.Root
        value={value}
        items={options}
        onValueChange={(next) => {
          if (next !== null) onChange(next);
        }}
      >
        <Select.Trigger
          className="native-select-trigger"
          aria-label={ariaLabel}
          title={current?.label ?? value}
        >
          <span className="native-select-label">{current?.label ?? value}</span>
          <Select.Icon className="native-select-chevron">
            <IconChevron size={11} />
          </Select.Icon>
        </Select.Trigger>
        <Select.Portal>
          <Select.Positioner
            className="native-select-positioner"
            side="bottom"
            align="end"
            sideOffset={5}
            alignItemWithTrigger={false}
          >
            <Select.Popup className="native-popover">
              <Select.List className="native-select-list">
                {options.map((opt) => (
                  <Select.Item
                    key={opt.value}
                    value={opt.value}
                    label={opt.label}
                    title={opt.label}
                    className="native-popover-item"
                  >
                    <span className="native-popover-check" aria-hidden="true">
                      <Select.ItemIndicator>
                        <IconCheck size={11} />
                      </Select.ItemIndicator>
                    </span>
                    <span className="native-popover-text">
                      <Select.ItemText className="native-popover-title">
                        {opt.label}
                      </Select.ItemText>
                      {opt.meta && (
                        <span className="native-popover-meta">{opt.meta}</span>
                      )}
                    </span>
                  </Select.Item>
                ))}
              </Select.List>
            </Select.Popup>
          </Select.Positioner>
        </Select.Portal>
      </Select.Root>
    </div>
  );
}

/**
 * macOS segmented control backed by Base UI RadioGroup with a GPU-only sliding pill thumb (`translateX`).
 * Uses equal-width grid columns so the thumb never animates `width`.
 * Enables sliding only after initial paint (`is-ready`) so load never animates.
 */
export function NativeSegmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (next: T) => void;
  ariaLabel: string;
}) {
  const [ready, setReady] = useState(false);

  const activeIdx = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );

  useEffect(() => {
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setReady(true));
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, []);

  return (
    <RadioGroup
      value={value}
      onValueChange={(next) => onChange(next as T)}
      aria-label={ariaLabel}
      className={`native-seg${ready ? " is-ready" : ""}`}
    >
      <span
        className="native-seg-thumb"
        aria-hidden="true"
        style={
          {
            width: `calc((100% - 6px) / ${options.length})`,
            "--seg-index": activeIdx,
          } as CSSProperties
        }
      />
      {options.map((opt) => (
        <Radio.Root
          key={opt.value}
          value={opt.value}
          className="native-seg-btn"
        >
          {opt.label}
        </Radio.Root>
      ))}
    </RadioGroup>
  );
}

/**
 * Tactile macOS switch backed by Base UI Switch with subtle thumb elongation on pointer press.
 */
export function NativeSwitch({
  checked,
  onChange,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
}) {
  return (
    <Switch.Root
      checked={checked}
      onCheckedChange={onChange}
      aria-label={ariaLabel}
      className="native-switch"
    >
      <Switch.Thumb className="native-switch-thumb" />
    </Switch.Root>
  );
}

/**
 * Asymmetric hold-to-confirm destructive action:
 * Press fills linearly over 1.5s via `clip-path`; releasing early snaps back in 200ms ease-out.
 */
export function HoldToResetButton({
  onConfirm,
  disabled = false,
  label = "Hold to Reset",
}: {
  onConfirm: () => void;
  disabled?: boolean;
  label?: string;
}) {
  const [holding, setHolding] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const startHold = () => {
    if (disabled) return;
    setHolding(true);
    timerRef.current = window.setTimeout(() => {
      setHolding(false);
      timerRef.current = null;
      onConfirm();
    }, 1500);
  };

  const cancelHold = () => {
    setHolding(false);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  return (
    <button
      type="button"
      disabled={disabled}
      className={`hold-reset-btn${holding ? " is-holding" : ""}`}
      onPointerDown={startHold}
      onPointerUp={cancelHold}
      onPointerLeave={cancelHold}
      onPointerCancel={cancelHold}
      onKeyDown={(e) => {
        if ((e.key === "Enter" || e.key === " ") && !e.repeat) startHold();
      }}
      onKeyUp={cancelHold}
    >
      <span className="hold-reset-base">{label}</span>
      <span className="hold-reset-fill" aria-hidden="true">
        Keep holding…
      </span>
    </button>
  );
}
