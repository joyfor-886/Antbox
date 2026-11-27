import type { ButtonHTMLAttributes, ReactNode } from "react"

type Variant = "primary" | "secondary" | "ghost" | "danger" | "quiet"
type Size = "sm" | "md" | "lg"

export function Button({
  variant = "secondary",
  size = "md",
  icon,
  trailing,
  full = false,
  className = "",
  children,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant
  size?: Size
  icon?: ReactNode
  trailing?: ReactNode
  full?: boolean
}) {
  return (
    <button
      type={type}
      className={`ab-btn ab-btn--${variant} ab-btn--${size}${full ? " is-full" : ""}${className ? ` ${className}` : ""}`}
      {...rest}
    >
      {icon}
      <span className="ab-btn-label">{children}</span>
      {trailing}
    </button>
  )
}

export function IconButton({
  label,
  active = false,
  size = "md",
  className = "",
  children,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string
  active?: boolean
  size?: Size
}) {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={`ab-icon-btn ab-icon-btn--${size}${active ? " is-on" : ""}${className ? ` ${className}` : ""}`}
      {...rest}
    >
      {children}
    </button>
  )
}
