/* Input：base-mira 风格的最小文本输入，颜色走语义 token。 */
import { forwardRef } from "react"
import type { InputHTMLAttributes } from "react"
import { cn } from "@/lib/utils"

export type InputProps = InputHTMLAttributes<HTMLInputElement>

export const Input = forwardRef<HTMLInputElement, InputProps>(({ className, type = "text", ...props }, ref) => (
  <input
    ref={ref}
    type={type}
    data-slot="input"
    className={cn(
      "flex h-8 w-full min-w-0 rounded-md border border-input bg-input/30 px-2 py-1 text-xs/relaxed text-foreground transition-[color,box-shadow] outline-none",
      "placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30",
      "disabled:cursor-not-allowed disabled:opacity-50",
      className
    )}
    {...props}
  />
))
Input.displayName = "Input"
