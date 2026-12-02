const SPRITE = "\n  <!-- 取自 antbot-logo.svg 的绿色标记；白色主项目名称不取 -->\n  <symbol id=\"ant-mark\" viewBox=\"0 0 158.2 95.87\">\n    <g fill=\"currentColor\" fill-rule=\"nonzero\">\n      <path d=\"M101.63 0l0 16.24 20.43 0 0 31.7c0,17.17 -13.73,31.17 -30.79,31.66 -4.12,5.62 -9.3,10.42 -15.25,14.09 4.53,1.42 9.35,2.19 14.34,2.19 26.43,0 47.94,-21.51 47.94,-47.94l0 -47.93 -36.66 0z\"/>\n      <path d=\"M47.93 16.24c-17.48,0 -31.7,14.22 -31.7,31.7 0,17.48 14.22,31.7 31.7,31.7 17.48,0 31.7,-14.22 31.7,-31.7l0 -31.7 -31.7 0zm0.96 79.63c-27.19,0.53 -49.42,-21.7 -48.89,-48.89 0.51,-25.85 23.16,-46.98 49.02,-46.98l46.84 0 0 46.83c0,25.86 -21.12,48.53 -46.98,49.03z\"/>\n      <path d=\"M68.88 30.69c-14.05,-7.42 -42.8,2.92 -33.77,20.26 6.03,11.57 18.82,-18.26 33.77,-20.26z\"/>\n      <path d=\"M151.37 89c0,3.77 -3.06,6.83 -6.83,6.83 -3.77,0 -6.83,-3.06 -6.83,-6.83 0,-3.77 3.06,-6.83 6.83,-6.83 3.77,0 6.83,3.06 6.83,6.83z\"/>\n    </g>\n  </symbol>\n  <symbol id=\"i-idphoto\" viewBox=\"0 0 24 24\">\n    <path d=\"M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16\"/>\n    <circle cx=\"12\" cy=\"10\" r=\"2.3\"/><path d=\"M7.7 17c.7-2.2 2.3-3.1 4.3-3.1s3.6.9 4.3 3.1\"/>\n  </symbol>\n  <symbol id=\"i-imagefix\" viewBox=\"0 0 24 24\">\n    <path d=\"M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5\"/>\n    <path d=\"M8.5 8h7M8.5 12h7M8.5 16h4\"/>\n  </symbol>\n  <symbol id=\"i-batch\" viewBox=\"0 0 24 24\">\n    <rect x=\"4\" y=\"4\" width=\"7\" height=\"10\" rx=\"1.5\"/>\n    <rect x=\"13\" y=\"4\" width=\"7\" height=\"6\" rx=\"1.5\"/>\n    <rect x=\"13\" y=\"12\" width=\"7\" height=\"8\" rx=\"1.5\"/>\n    <rect x=\"4\" y=\"16\" width=\"7\" height=\"4\" rx=\"1.5\"/>\n  </symbol>\n  <symbol id=\"i-plus\" viewBox=\"0 0 24 24\"><path d=\"M12 5v14M5 12h14\"/></symbol>\n  <symbol id=\"i-search\" viewBox=\"0 0 24 24\"><circle cx=\"10.5\" cy=\"10.5\" r=\"6.2\"/><path d=\"m15.2 15.2 4.6 4.6\"/></symbol>\n  <symbol id=\"i-lock\" viewBox=\"0 0 24 24\"><rect x=\"5.5\" y=\"10\" width=\"13\" height=\"9.5\" rx=\"1.2\"/><path d=\"M8.5 10V7.5a3.5 3.5 0 0 1 7 0V10\"/></symbol>\n  <symbol id=\"i-check\" viewBox=\"0 0 24 24\"><path d=\"m5 12.5 4.3 4.3L19 6.8\"/></symbol>\n  <symbol id=\"i-close\" viewBox=\"0 0 24 24\"><path d=\"m6 6 12 12M18 6 6 18\"/></symbol>\n  <symbol id=\"i-history\" viewBox=\"0 0 24 24\">\n    <path d=\"M4.5 10.2A7.8 7.8 0 1 1 5 16\"/>\n    <path d=\"M4.5 5.5v4.7h4.7\"/>\n    <path d=\"M12 8v4.6l2.8 1.7\"/>\n  </symbol>\n  <symbol id=\"i-list\" viewBox=\"0 0 24 24\">\n    <rect x=\"4\" y=\"5\" width=\"3\" height=\"3\" rx=\"1\"/>\n    <rect x=\"4\" y=\"10.5\" width=\"3\" height=\"3\" rx=\"1\"/>\n    <rect x=\"4\" y=\"16\" width=\"3\" height=\"3\" rx=\"1\"/>\n    <path d=\"M10 6.5h10M10 12h10M10 17.5h10\"/>\n  </symbol>\n  <symbol id=\"i-grid\" viewBox=\"0 0 24 24\">\n    <rect x=\"4\" y=\"4\" width=\"6.5\" height=\"6.5\" rx=\"1.5\"/>\n    <rect x=\"13.5\" y=\"4\" width=\"6.5\" height=\"6.5\" rx=\"1.5\"/>\n    <rect x=\"4\" y=\"13.5\" width=\"6.5\" height=\"6.5\" rx=\"1.5\"/>\n    <rect x=\"13.5\" y=\"13.5\" width=\"6.5\" height=\"6.5\" rx=\"1.5\"/>\n  </symbol>\n  <symbol id=\"i-theme\" viewBox=\"0 0 24 24\">\n    <path d=\"M12 3.2a8.8 8.8 0 1 0 0 17.6c1.2 0 2-.8 2-2 0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.2 0-1.1.9-2 2-2h1.2a4.6 4.6 0 0 0 4.6-4.6c0-3.6-3.9-6.6-8.8-6.6Z\"/>\n    <circle cx=\"7.4\" cy=\"10.2\" r=\".85\" fill=\"currentColor\" stroke=\"none\"/>\n    <circle cx=\"9.5\" cy=\"6.6\" r=\".85\" fill=\"currentColor\" stroke=\"none\"/>\n    <circle cx=\"13.9\" cy=\"6.2\" r=\".85\" fill=\"currentColor\" stroke=\"none\"/>\n    <circle cx=\"17\" cy=\"9.2\" r=\".85\" fill=\"currentColor\" stroke=\"none\"/>\n  </symbol>\n  <symbol id=\"i-arrow\" viewBox=\"0 0 24 24\"><path d=\"M5 12h13M13 7l5 5-5 5\"/></symbol>\n  <symbol id=\"i-rotate\" viewBox=\"0 0 24 24\"><path d=\"M4 10a8 8 0 1 1 2.3 6.3\"/><path d=\"M4 5v5h5\"/></symbol>\n  <symbol id=\"i-corners\" viewBox=\"0 0 24 24\"><path d=\"M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5\"/></symbol>\n  <symbol id=\"i-rescan\" viewBox=\"0 0 24 24\"><path d=\"M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5\"/><path d=\"M9 12h6\"/></symbol>\n  <symbol id=\"i-chev\" viewBox=\"0 0 24 24\"><path d=\"m9 7 5 5-5 5\"/></symbol>\n  <symbol id=\"i-info\" viewBox=\"0 0 24 24\"><circle cx=\"12\" cy=\"12\" r=\"8\"/><path d=\"M12 11v5M12 8v.2\"/></symbol>\n  <symbol id=\"i-compare\" viewBox=\"0 0 24 24\"><path d=\"M12 4v16\"/><path d=\"M6 8H4v8h2M18 8h2v8h-2\"/></symbol>\n  <symbol id=\"i-sliders\" viewBox=\"0 0 24 24\">\n    <path d=\"M4 7h8M17 7h3M4 17h3M11 17h9\"/>\n    <circle cx=\"15\" cy=\"7\" r=\"2\"/><circle cx=\"9\" cy=\"17\" r=\"2\"/>\n  </symbol>\n  <symbol id=\"i-more\" viewBox=\"0 0 24 24\">\n    <circle cx=\"5.5\" cy=\"12\" r=\"1.2\" fill=\"currentColor\" stroke=\"none\"/>\n    <circle cx=\"12\" cy=\"12\" r=\"1.2\" fill=\"currentColor\" stroke=\"none\"/>\n    <circle cx=\"18.5\" cy=\"12\" r=\"1.2\" fill=\"currentColor\" stroke=\"none\"/>\n  </symbol>\n  <symbol id=\"i-bell\" viewBox=\"0 0 24 24\">\n    <path d=\"M6.6 9.5a5.4 5.4 0 0 1 10.8 0c0 4.2 1.6 5.8 1.6 5.8H5s1.6-1.6 1.6-5.8Z\"/>\n    <path d=\"M10 18.2a2 2 0 0 0 4 0\"/>\n  </symbol>\n  <symbol id=\"i-store\" viewBox=\"0 0 24 24\">\n    <path d=\"M4 9.2 5.4 4h13.2L20 9.2\"/>\n    <path d=\"M4.8 9.2h14.4v9.6a1.2 1.2 0 0 1-1.2 1.2H6a1.2 1.2 0 0 1-1.2-1.2V9.2Z\"/>\n    <path d=\"M9.5 20v-5.4h5V20\"/>\n  </symbol>\n  <symbol id=\"i-gear\" viewBox=\"0 0 24 24\">\n    <path d=\"M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z\"/>\n    <circle cx=\"12\" cy=\"12\" r=\"3\"/>\n  </symbol>\n\n  <symbol id=\"i-files\" viewBox=\"0 0 24 24\">\n    <path d=\"M8.5 3.5h7l3 3v10.5h-10z\"/>\n    <path d=\"M6 7v13.5h10\"/>\n  </symbol>\n  <symbol id=\"i-chat\" viewBox=\"0 0 24 24\">\n    <path d=\"M4.5 5.5h15v10h-9l-4 3v-3h-2Z\"/>\n    <path d=\"M8.5 9.5h7M8.5 12.5h4\"/>\n  </symbol>\n  <symbol id=\"i-print\" viewBox=\"0 0 24 24\">\n    <path d=\"M7 8V4h10v4M7 17H5a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2\"/>\n    <path d=\"M7 14h10v6H7z\"/>\n  </symbol>\n  <symbol id=\"i-grip\" viewBox=\"0 0 24 24\">\n    <path d=\"M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01\"/>\n  </symbol>\n"


const SPRITE_EXTRA = `
  <symbol id="i-table" viewBox="0 0 24 24">
    <rect x="4" y="5" width="16" height="15" rx="1.5"/>
    <path d="M4 9.5h16M4 14h16M9.5 9.5V20"/>
  </symbol>
  <symbol id="i-import" viewBox="0 0 24 24">
    <path d="M12 4v11"/><path d="m8 11 4 4 4-4"/><path d="M5 18v2h14v-2"/>
  </symbol>
  <symbol id="i-export" viewBox="0 0 24 24">
    <path d="M12 16V5"/><path d="m8 9 4-4 4 4"/><path d="M5 18v2h14v-2"/>
  </symbol>
  <symbol id="i-folder" viewBox="0 0 24 24">
    <path d="M3.5 6.5h6l2 2h9v10h-17z"/>
  </symbol>
  <symbol id="i-image" viewBox="0 0 24 24">
    <rect x="4" y="4" width="16" height="16" rx="2"/>
    <circle cx="9" cy="9.5" r="1.6"/>
    <path d="m5.5 18 5-5 3.5 3.5 2.5-2.5 3 3"/>
  </symbol>
  <symbol id="i-text" viewBox="0 0 24 24">
    <path d="M5 5h14M12 5v14M8.5 19h7"/>
  </symbol>
  <symbol id="i-link" viewBox="0 0 24 24">
    <path d="M10 14 14 10"/>
    <path d="M8.5 17.5 7 19a3 3 0 0 1-4-4l3-3a3 3 0 0 1 4 0"/>
    <path d="M15.5 6.5 17 5a3 3 0 0 1 4 4l-3 3a3 3 0 0 1-4 0"/>
  </symbol>
  <symbol id="i-alert" viewBox="0 0 24 24">
    <circle cx="12" cy="12" r="8"/><path d="M12 7.5v5M12 16v.2"/>
  </symbol>
  <symbol id="i-trash" viewBox="0 0 24 24">
    <path d="M4.5 7h15M9 7V4.5h6V7M6.5 7l.7 13h9.6l.7-13M10 11v5M14 11v5"/>
  </symbol>
  <symbol id="i-minus" viewBox="0 0 24 24"><path d="M5 12h14"/></symbol>
  <symbol id="i-copy" viewBox="0 0 24 24">
    <rect x="8" y="8" width="11" height="12" rx="1.5"/>
    <path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8"/>
  </symbol>
  <symbol id="i-pencil" viewBox="0 0 24 24">
    <path d="m4 20 4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10z"/>
    <path d="m13.5 5.5 3 3"/>
  </symbol>
  <symbol id="i-crop" viewBox="0 0 24 24">
    <path d="M7 3.5v13.5h13.5"/><path d="M3.5 7H17v13.5"/>
  </symbol>
  <symbol id="i-maximize" viewBox="0 0 24 24">
    <path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>
    <path d="m4 4 5 5M20 4l-5 5M20 20l-5-5M4 20l5-5"/>
  </symbol>
  <symbol id="i-minimize" viewBox="0 0 24 24">
    <path d="M9 4v5H4M15 4v5h5M15 20v-5h5M9 20v-5H4"/>
    <path d="m4 9 5-5M20 9l-5-5M20 15l-5 5M4 15l5 5"/>
  </symbol>
  <symbol id="i-sheet" viewBox="0 0 24 24">
    <path d="M6 3.5h7l5 5V20.5H6z"/><path d="M13 3.5v5h5"/><path d="M9 12h6M9 15.5h4"/>
  </symbol>
  <symbol id="i-align-left" viewBox="0 0 24 24">
    <path d="M4 4v16M7 7.5h11M7 12h8M7 16.5h13"/>
  </symbol>
  <symbol id="i-align-hcenter" viewBox="0 0 24 24">
    <path d="M12 4v16M6 7.5h12M8.5 12h7M5 16.5h14"/>
  </symbol>
  <symbol id="i-align-right" viewBox="0 0 24 24">
    <path d="M20 4v16M6 7.5h11M9 12h8M4 16.5h13"/>
  </symbol>
  <symbol id="i-align-top" viewBox="0 0 24 24">
    <path d="M4 4h16"/><rect x="7" y="7" width="3" height="11" rx="1"/><rect x="14" y="7" width="3" height="8" rx="1"/>
  </symbol>
  <symbol id="i-align-vcenter" viewBox="0 0 24 24">
    <path d="M4 12h16"/><rect x="7" y="6" width="3" height="12" rx="1"/><rect x="14" y="8.5" width="3" height="7" rx="1"/>
  </symbol>
  <symbol id="i-align-bottom" viewBox="0 0 24 24">
    <path d="M4 20h16"/><rect x="7" y="6" width="3" height="11" rx="1"/><rect x="14" y="9" width="3" height="8" rx="1"/>
  </symbol>
  <symbol id="i-distribute-h" viewBox="0 0 24 24">
    <path d="M4 4v16M20 4v16"/><rect x="8" y="7" width="3" height="10" rx="1"/><rect x="13" y="7" width="3" height="10" rx="1"/>
  </symbol>
  <symbol id="i-distribute-v" viewBox="0 0 24 24">
    <path d="M4 4h16M4 20h16"/><rect x="7" y="8" width="10" height="3" rx="1"/><rect x="7" y="13" width="10" height="3" rx="1"/>
  </symbol>
  <symbol id="i-magnet" viewBox="0 0 24 24">
    <path d="M7 3.5v7.5a5 5 0 0 0 10 0V3.5"/><path d="M7 7.5h3.5M13.5 7.5H17"/>
  </symbol>
  <symbol id="i-slots" viewBox="0 0 24 24">
    <rect x="4" y="11" width="16" height="8.5" rx="1.5" stroke-dasharray="3 2.2"/><path d="M12 3v6.5m0 0 2.8-2.8M12 9.5 9.2 6.7"/>
  </symbol>
  <symbol id="i-flat" viewBox="0 0 24 24">
    <path d="M4 8.5c3-2.8 5.2 2.8 8.2 0s5.2 2.8 8.2 0"/>
    <path d="M4 16h16M13 13h7M17 10v6"/>
  </symbol>
  <symbol id="i-eraser" viewBox="0 0 24 24">
    <path d="m6.5 16.5 7.8-7.8a2 2 0 0 1 3 3l-5.3 5.3H6.5Z"/>
    <path d="M4 20h16M4 16.5h16"/>
  </symbol>
  <symbol id="i-layout" viewBox="0 0 24 24">
    <rect x="4" y="4" width="16" height="16" rx="2"/>
    <path d="M8 8h8v8H8zM4 8h4M16 8h4M8 16v4M16 16v4"/>
  </symbol>
  <symbol id="i-review" viewBox="0 0 24 24">
    <rect x="4" y="5" width="12" height="15" rx="2"/>
    <path d="M8 3.5h10a2 2 0 0 1 2 2V18"/>
    <path d="m7 12 2 2 4-4"/>
  </symbol>
  <symbol id="i-flip" viewBox="0 0 24 24">
    <path d="M12 3.5v17M7 8l5-4.5L17 8M7 16l5 4.5L17 16"/>
  </symbol>
  <symbol id="i-ink" viewBox="0 0 24 24">
    <path d="M12 3.5c3 4 5 6.2 5 9a5 5 0 0 1-10 0c0-2.8 2-5 5-9Z"/>
    <path d="M4 20 20 4"/>
  </symbol>
`

/** One hidden sprite for every app icon; render once inside the app root. */
export function Sprite() {
  return (
    <>
      <svg className="sprite" aria-hidden="true" dangerouslySetInnerHTML={{ __html: SPRITE }} />
      <svg className="sprite" aria-hidden="true" dangerouslySetInnerHTML={{ __html: SPRITE_EXTRA }} />
    </>
  )
}

export function Icon({ name, className = "ic" }: { name: string; className?: string }) {
  return (
    <svg className={className} aria-hidden="true">
      <use href={`#${name}`} />
    </svg>
  )
}

export function Star({ filled = false, className = "ic" }: { filled?: boolean; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill={filled ? "currentColor" : "none"} aria-hidden="true">
      <path d="m12 3.8 2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.8-5.2 2.8 1-5.8-4.2-4.1 5.8-.8Z" />
    </svg>
  )
}
