/* Card 原语：class 串照搬 Antot web/components/ui/card.tsx（base-mira），去 TDesign 遗留。 */
import type { HTMLAttributes } from "react"
import { cn } from "@/lib/utils"

type DivProps = HTMLAttributes<HTMLDivElement>

export function Card({ className, size = "default", ...props }: DivProps & { size?: "default" | "sm" }) {
  return (
    <div
      data-slot="card"
      data-size={size}
      className={cn(
        "group/card flex flex-col gap-4 overflow-hidden rounded-lg bg-card p-4 text-xs/relaxed text-card-foreground ring-1 ring-foreground/10 data-[size=sm]:gap-3 data-[size=sm]:p-3",
        className
      )}
      {...props}
    />
  )
}

export function CardHeader({ className, ...props }: DivProps) {
  return <div data-slot="card-header" className={cn("grid auto-rows-min items-start gap-1 px-0", className)} {...props} />
}

export function CardTitle({ className, ...props }: DivProps) {
  return <div data-slot="card-title" className={cn("font-heading text-sm font-medium", className)} {...props} />
}

export function CardDescription({ className, ...props }: DivProps) {
  return <div data-slot="card-description" className={cn("text-xs/relaxed text-muted-foreground", className)} {...props} />
}

export function CardContent({ className, ...props }: DivProps) {
  return <div data-slot="card-content" className={cn("", className)} {...props} />
}

export function CardFooter({ className, ...props }: DivProps) {
  return <div data-slot="card-footer" className={cn("flex items-center", className)} {...props} />
}
