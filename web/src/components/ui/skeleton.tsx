/* Skeleton：照搬 Antot web/components/ui/skeleton.tsx（bg-muted + animate-pulse）。 */
import type { HTMLAttributes } from "react"
import { cn } from "@/lib/utils"

export function Skeleton({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div data-slot="skeleton" className={cn("animate-pulse rounded-md bg-muted", className)} {...props} />
}
