import type { ButtonHTMLAttributes, ReactNode } from "react"

type Variant = "primary" | "secondary" | "ghost" | "danger" | "quiet"
type Size = "sm" | "md" | "lg"

export function V17Button({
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
      className={`v17-btn v17-btn--${variant} v17-btn--${size}${full ? " is-full" : ""}${className ? ` ${className}` : ""}`}
      {...rest}
    >
      {icon}
      <span className="v17-btn-label">{children}</span>
      {trailing}
    </button>
  )
}

export function V17IconButton({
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
      className={`v17-icon-btn v17-icon-btn--${size}${active ? " is-on" : ""}${className ? ` ${className}` : ""}`}
      {...rest}
    >
      {children}
    </button>
  )
}
