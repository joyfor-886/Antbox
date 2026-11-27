/*
 * EnhanceGlyph.tsx —— 增强档位的「迷你成品页」图示。
 *
 * 每个档位画一张小纸页，用页面上的线条/叠加层直观表达「这一档对纸做了什么」：
 * 彩色=彩线、灰度=灰线、黑白=纯黑粗线、去阴影=暗角被抹平、白平衡=暖偏被校正、
 * 高对比=字更实、自动= sparkle、不增强=保留原照片。
 *
 * 纸面/墨色用 --glyph-* token（暗色主题单独收一档，避免白纸刺眼）；
 * 选中态由外层 tile 的边框/底色/标签色表达，不改纸页内容色。
 */
import type { ReactNode } from "react"
import type { EnhancePreset } from "@/lib/imagefix/contract"

const PAGE = { x: 4.5, y: 3.5, width: 27, height: 37, rx: 3 }

function Lines({ fills, height = 2 }: { fills: string[]; height?: number }) {
  const ys = [11, 16.5, 22, 27.5, 33]
  return (
    <>
      {ys.map((y, i) => (
        <rect key={y} x={9} y={y} width={i === ys.length - 1 ? 12 : 18} height={height} rx={1} fill={fills[i % fills.length]} />
      ))}
    </>
  )
}

function Page({ children }: { children?: ReactNode }) {
  return (
    <>
      <rect {...PAGE} fill="var(--glyph-paper)" stroke="var(--glyph-edge)" strokeWidth={1} />
      {children}
    </>
  )
}

export function EnhanceGlyph({ mode }: { mode: EnhancePreset }) {
  return (
    <svg className="ab-enhance-glyph" viewBox="0 0 36 44" aria-hidden="true" focusable="false">
      {mode === "auto" && (
        <Page>
          <Lines fills={["var(--glyph-ink)"]} />
          <path d="M27.5 5.2l1.3 3 3 1.3-3 1.3-1.3 3-1.3-3-3-1.3 3-1.3z" fill="var(--teal)" />
        </Page>
      )}
      {mode === "color" && (
        <Page>
          <Lines fills={["#d24545", "#3a6ea5", "#3f9d63", "#d24545", "#3a6ea5"]} />
          <circle cx={26} cy={9.5} r={2.6} fill="none" stroke="#d24545" strokeWidth={1.3} />
        </Page>
      )}
      {mode === "gray" && (
        <Page>
          <Lines fills={["#5c6763", "#8b948f", "#5c6763", "#a7afab", "#8b948f"]} />
        </Page>
      )}
      {mode === "bw" && (
        <Page>
          <rect {...PAGE} fill="#ffffff" stroke="var(--glyph-edge)" strokeWidth={1} />
          <Lines fills={["#000000"]} height={2.6} />
        </Page>
      )}
      {mode === "stamp_bw" && (
        <Page>
          <rect {...PAGE} fill="#ffffff" stroke="var(--glyph-edge)" strokeWidth={1} />
          <Lines fills={["#000000"]} height={2.2} />
          <circle cx={25.5} cy={10} r={3.2} fill="none" stroke="#d24545" strokeWidth={1.4} />
        </Page>
      )}
      {mode === "contrast" && (
        <Page>
          {/* 由淡到实：对比增强是「拉开明暗」，和纯二值的黑白区分开。 */}
          <rect x={9} y={11} width={18} height={1.6} rx={0.8} fill="#c3cac6" />
          <rect x={9} y={16.5} width={18} height={1.6} rx={0.8} fill="#a9b2ae" />
          <rect x={9} y={22} width={18} height={2.6} rx={1} fill="#2b3633" />
          <rect x={9} y={27.5} width={18} height={2.6} rx={1} fill="#1d2725" />
          <rect x={9} y={33} width={12} height={2.6} rx={1} fill="#1d2725" />
        </Page>
      )}
      {mode === "shadow" && (
        <Page>
          <defs>
            <linearGradient id="eg-shadow" x1="0" y1="1" x2="1" y2="0">
              <stop offset="0" stopColor="#1e2826" stopOpacity="0.42" />
              <stop offset="0.55" stopColor="#1e2826" stopOpacity="0.12" />
              <stop offset="1" stopColor="#1e2826" stopOpacity="0" />
            </linearGradient>
          </defs>
          <Lines fills={["var(--glyph-ink)"]} />
          <rect {...PAGE} fill="url(#eg-shadow)" />
          <path d="M9 35.5l3-3M9 32.5l1.6-1.6" stroke="var(--teal)" strokeWidth={1.3} strokeLinecap="round" />
        </Page>
      )}
      {mode === "white" && (
        <Page>
          <rect x={PAGE.x} y={PAGE.y} width={13.5} height={PAGE.height} rx={PAGE.rx} fill="#e8b96a" opacity={0.32} />
          <Lines fills={["var(--glyph-ink)"]} />
          <path d="M18 6v32" stroke="var(--glyph-ink)" strokeWidth={0.9} strokeDasharray="2 2" opacity={0.55} />
        </Page>
      )}
      {mode === "photo" && (
        <Page>
          <circle cx={24.5} cy={12} r={3} fill="#e0a23c" />
          <path d="M8.5 34l7-11 5 6.5 4-5 6 9.5z" fill="var(--glyph-ink)" opacity={0.72} />
          <path d="M8.5 34l5-7 3.5 4.5" fill="none" stroke="var(--glyph-paper)" strokeWidth={0.8} opacity={0.5} />
        </Page>
      )}
    </svg>
  )
}