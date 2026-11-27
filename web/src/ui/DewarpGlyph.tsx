/*
 * DewarpGlyph.tsx —— 拉直档位的「迷你成品页」图示。
 *
 * 三档各回答一个问题——它拉直的是什么：
 * 自动 = 微弯字行 + teal 星芒（内核自动选路）；
 * 文本行 = 左弯右直 + 虚线分界（只把文字行摆平）；
 * 模型拉直 = 弯纸边 + 直靶框 + 两侧压平箭头（整页几何回正）。
 *
 * 纸面/墨色沿用增强 glyph 的 --glyph-* token；选中态由外层 tile 表达。
 */
import type { DewarpMethod } from "@/lib/imagefix/contract"

const PAGE = { x: 4.5, y: 3.5, width: 27, height: 37, rx: 3 }

export function DewarpGlyph({ mode }: { mode: DewarpMethod }) {
  return (
    <svg className="ab-enhance-glyph" viewBox="0 0 36 44" aria-hidden="true" focusable="false">
      {mode === "auto" && (
        <>
          <rect {...PAGE} fill="var(--glyph-paper)" stroke="var(--glyph-edge)" strokeWidth={1} />
          <path
            d="M9 15 Q13.5 12.4 18 15 T27 15 M9 21 Q13.5 18.4 18 21 T27 21 M9 27 Q13.5 24.4 18 27 T27 27 M9 33 Q13.5 30.4 18 33 T27 33"
            fill="none"
            stroke="var(--glyph-ink)"
            strokeWidth={2}
            strokeLinecap="round"
          />
          <path d="M27.5 5.2l1.3 3 3 1.3-3 1.3-1.3 3-1.3-3-3-1.3 3-1.3z" fill="var(--teal)" />
        </>
      )}
      {mode === "text" && (
        <>
          <rect {...PAGE} fill="var(--glyph-paper)" stroke="var(--glyph-edge)" strokeWidth={1} />
          <path d="M15.8 10.5V36.5" stroke="var(--teal)" strokeWidth={1} strokeDasharray="2 2" opacity={0.75} />
          <path
            d="M9 15 Q12.4 12.4 15 15 M16.6 15H27 M9 21 Q12.4 18.4 15 21 M16.6 21H27 M9 27 Q12.4 24.4 15 27 M16.6 27H27 M9 33 Q12.4 30.4 15 33 M16.6 33H27"
            fill="none"
            stroke="var(--glyph-ink)"
            strokeWidth={2}
            strokeLinecap="round"
          />
        </>
      )}
      {mode === "uvdoc" && (
        <>
          <path d="M7 6H29Q32 23 29 40H7Q4 23 7 6Z" fill="var(--glyph-paper)" stroke="var(--glyph-edge)" />
          <rect x={7} y={6} width={22} height={34} rx={2} fill="none" stroke="var(--teal)" strokeWidth={1} strokeDasharray="2.4 2.2" />
          <path d="M10.5 16H25.5 M10.5 22H25.5 M10.5 28H21" stroke="var(--glyph-ink)" strokeWidth={2} strokeLinecap="round" />
          <path
            d="M2.4 23H5.2 M3.9 21.7L5.2 23L3.9 24.3 M33.6 23H30.8 M32.1 21.7L30.8 23L32.1 24.3"
            fill="none"
            stroke="var(--teal)"
            strokeWidth={1.2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}
    </svg>
  )
}