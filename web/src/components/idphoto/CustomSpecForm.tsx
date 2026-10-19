/*
 * CustomSpecForm.tsx —— 自定义尺寸。
 *
 * 为什么这个表单必须问「每英寸点数」：毫米与像素是两个坐标系，中间那座桥就是点数。
 * 目录里大量条目 dpi 为 null（来源没写），所以这里不能替店员默认 300 ——
 * 选毫米单位时点数是**必填**，填了才算得出像素；选像素单位时点数可留空，
 * 留空就只报像素、不编造毫米。
 *
 * 存的东西全在 localStorage（见 lib/idphoto/storage），这一栏没有网络调用。
 */
import { useState, type ReactNode } from "react"
import { Plus } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import { BG_CHOICES, DPI_MAX_ALLOWED, DPI_MIN_ALLOWED, type CustomSpecDraft, type CustomUnit } from "@/lib/idphoto/catalog"

const EMPTY: CustomSpecDraft = {
  name: "",
  unit: "mm",
  width: 0,
  height: 0,
  dpi: null,
  kbMax: null,
  kbMin: null,
  bg: [],
}

function toNumber(text: string): number {
  const n = Number(text.replace(/[，,\s]/g, ""))
  return Number.isFinite(n) ? n : 0
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-xs/relaxed text-muted-foreground">
        {label}
        {hint ? <span className="text-muted-foreground/70">（{hint}）</span> : null}
      </span>
      {children}
    </label>
  )
}

export function CustomSpecForm({
  onAdd,
  onClose,
}: {
  onAdd: (draft: CustomSpecDraft) => { ok: boolean; problems: string[] }
  onClose: () => void
}) {
  const [draft, setDraft] = useState<CustomSpecDraft>(EMPTY)
  const [sizeText, setSizeText] = useState({ width: "", height: "" })
  const [dpiText, setDpiText] = useState("")
  const [kbText, setKbText] = useState("")
  const [problems, setProblems] = useState<string[]>([])

  const patch = (next: Partial<CustomSpecDraft>) => setDraft((prev) => ({ ...prev, ...next }))

  const syncSize = (width: string, height: string) => {
    setSizeText({ width, height })
    patch({ width: toNumber(width), height: toNumber(height) })
  }

  const syncDpi = (text: string) => {
    setDpiText(text)
    const n = text.trim() === "" ? null : toNumber(text)
    patch({ dpi: n != null && n > 0 ? n : null })
  }

  const syncKb = (text: string) => {
    setKbText(text)
    const n = text.trim() === "" ? null : toNumber(text)
    patch({ kbMax: n != null && n > 0 ? n : null })
  }

  const toggleBg = (name: string) => {
    patch({ bg: draft.bg.includes(name) ? draft.bg.filter((b) => b !== name) : [...draft.bg, name] })
  }

  const submit = () => {
    const result = onAdd(draft)
    setProblems(result.problems)
    if (result.ok) onClose()
  }

  const unitHint = (unit: CustomUnit) => (unit === "mm" ? `换算要填点数 ${DPI_MIN_ALLOWED}–${DPI_MAX_ALLOWED}` : `可留空点数，留空则不写毫米`)

  return (
    <div className="flex flex-col gap-2.5 rounded-lg border border-dashed border-border bg-input/20 p-3">
      <div className="flex items-center justify-between">
        <p className="font-heading text-sm font-medium">自定义一档尺寸</p>
        <span className="text-xs/relaxed text-muted-foreground">只有这一栏的数字是我们自己填的</span>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <Field label="店里怎么叫这一档">
          <Input
            value={draft.name}
            placeholder="例：王同学省考报名用"
            onChange={(e) => patch({ name: e.target.value })}
          />
        </Field>

        <div className="flex flex-col gap-1">
          <span className="text-xs/relaxed text-muted-foreground">量的单位</span>
          <div className="flex gap-1">
            {(["mm", "px"] as const).map((unit) => (
              <button
                key={unit}
                type="button"
                title={unitHint(unit)}
                onClick={() => patch({ unit })}
                className={cn(
                  "flex-1 rounded-md border px-2 py-1 text-xs/relaxed transition-colors outline-none",
                  "focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30",
                  draft.unit === unit
                    ? "border-ring bg-accent text-foreground"
                    : "border-border bg-input/20 text-muted-foreground hover:bg-muted",
                )}
              >
                {unit === "mm" ? "毫米" : "像素"}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-xs/relaxed text-muted-foreground">
            宽 × 高
            <span className="text-muted-foreground/70">（{draft.unit === "mm" ? "毫米" : "像素"}）</span>
          </span>
          <div className="flex items-center gap-1.5">
            <Input
              inputMode="numeric"
              value={sizeText.width}
              placeholder={draft.unit === "mm" ? "35" : "413"}
              onChange={(e) => syncSize(e.target.value, sizeText.height)}
            />
            <span className="text-xs/relaxed text-muted-foreground">×</span>
            <Input
              inputMode="numeric"
              value={sizeText.height}
              placeholder={draft.unit === "mm" ? "53" : "626"}
              onChange={(e) => syncSize(sizeText.width, e.target.value)}
            />
          </div>
        </div>

        <Field
          label="每英寸点数"
          hint={draft.unit === "mm" ? "毫米换算必填" : "可留空"}
        >
          <Input
            inputMode="numeric"
            value={dpiText}
            placeholder={draft.unit === "mm" ? "300" : "留空则不写毫米"}
            onChange={(e) => syncDpi(e.target.value)}
          />
        </Field>

        <Field label="文件大小上限" hint="KB，留空表示不限制">
          <Input inputMode="numeric" value={kbText} placeholder="200" onChange={(e) => syncKb(e.target.value)} />
        </Field>

        <div className="flex flex-col gap-1">
          <span className="text-xs/relaxed text-muted-foreground">允许的底色，可多选</span>
          <div className="flex flex-wrap gap-1">
            {BG_CHOICES.map((name) => (
              <button
                key={name}
                type="button"
                aria-pressed={draft.bg.includes(name)}
                onClick={() => toggleBg(name)}
                className={cn(
                  "h-6 rounded-full border px-2 text-xs/relaxed transition-colors outline-none",
                  "focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30",
                  draft.bg.includes(name)
                    ? "border-ring bg-accent text-foreground"
                    : "border-border bg-input/20 text-muted-foreground hover:bg-muted",
                )}
              >
                {name}底
              </button>
            ))}
          </div>
        </div>
      </div>

      {problems.length > 0 ? (
        <ul className="flex flex-col gap-0.5 rounded-md border border-destructive/30 bg-destructive/5 p-2 text-xs/relaxed text-destructive">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}

      <div className="flex justify-end gap-1.5">
        <Button variant="ghost" size="sm" onClick={onClose}>
          先不填
        </Button>
        <Button size="sm" onClick={submit}>
          <Plus />存下这一档
        </Button>
      </div>
    </div>
  )
}
