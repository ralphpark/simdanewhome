// Artwork from the approved docs/erp/design/AppIcon.dc.html.
export const appIcons = {
  clients: { label: '거래처', bg: '#E4EDF6', mid: '#C2D6EA', deep: '#24507A',
    fillPath: 'M6 4.5A1.5 1.5 0 0 1 7.5 3h9A1.5 1.5 0 0 1 18 4.5V21H6z',
    strokePath: 'M4 21h16 M6 21V4.5A1.5 1.5 0 0 1 7.5 3h9A1.5 1.5 0 0 1 18 4.5V21 M9.5 7h1 M13.5 7h1 M9.5 10.5h1 M13.5 10.5h1 M9.5 14h1 M13.5 14h1 M10.5 21v-3.2h3V21' },
  channels: { label: '채널·결제', bg: '#F5EEDF', mid: '#E8D5AC', deep: '#7A5A1E',
    fillPath: 'M3 9.5h18v3H3z',
    strokePath: 'M4.5 5.5h15A1.5 1.5 0 0 1 21 7v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17V7a1.5 1.5 0 0 1 1.5-1.5z M3 9.5h18 M6.5 15h3.5 M15.5 15h2' },
  billing: { label: '청구·세금계산서', bg: '#E3EFE8', mid: '#BBD9C9', deep: '#03473E',
    fillPath: 'M7.5 3H14l4 4v12.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19.5v-15A1.5 1.5 0 0 1 7.5 3z',
    strokePath: 'M14 3H7.5A1.5 1.5 0 0 0 6 4.5v15A1.5 1.5 0 0 0 7.5 21h9a1.5 1.5 0 0 0 1.5-1.5V7z M14 3v4h4 M9 11h6 M9 14.5h6 M9 18h3' },
  bank: { label: '입금·은행', bg: '#DFF0EE', mid: '#AED9D3', deep: '#0E5A55',
    fillPath: 'M3.5 9 12 4l8.5 5z',
    strokePath: 'M3.5 9 12 4l8.5 5z M5.5 11.5v6 M9.8 11.5v6 M14.2 11.5v6 M18.5 11.5v6 M3.5 20.5h17' },
  receivables: { label: '미수금', bg: '#F7E6DE', mid: '#EEC4B0', deep: '#9A3F22',
    fillPath: 'M15 6.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11z',
    strokePath: 'M9.5 6.6A5.5 5.5 0 1 0 9.5 17.4 M15 6.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11z M15 9.3V12l1.9 1.2' },
  crm: { label: 'CRM · 고객관리', bg: '#F1E6F1', mid: '#DEC2E0', deep: '#6B3570',
    fillPath: 'M9 4.8a3.2 3.2 0 1 1 0 6.4 3.2 3.2 0 0 1 0-6.4z',
    strokePath: 'M9 4.8a3.2 3.2 0 1 1 0 6.4 3.2 3.2 0 0 1 0-6.4z M3.5 19.5c.6-3 2.8-4.8 5.5-4.8s4.9 1.8 5.5 4.8 M15.6 5.1a3.1 3.1 0 0 1 0 6 M17.6 14.9c1.6.7 2.6 2.2 2.9 4.6' },
  quote: { label: '견적', bg: '#E8E9F6', mid: '#C9CBEB', deep: '#3B3F86',
    fillPath: 'M7.5 3H13.5L18 7.5V13H6V4.5A1.5 1.5 0 0 1 7.5 3z',
    strokePath: 'M13.5 3H7.5A1.5 1.5 0 0 0 6 4.5v15A1.5 1.5 0 0 0 7.5 21h9a1.5 1.5 0 0 0 1.5-1.5v-12z M13.5 3v4.5H18 M9 9h4 M9 12h6 M8.5 17.6c1-1.4 1.8-2 2.3-1.4.5.6-.4 1.8.3 2 .6.2 1.2-1.2 1.9-1 .5.1.6.8 1.5.8h1' },
  subscriptions: {label:"계약·구독",bg:"#E6F1EA",mid:"#C3DFCF",deep:"#28674E",fillPath:"M4 5h16v15H4z",strokePath:"M5 5h14v15H5z M8 3v4 M16 3v4 M5 10h14 M9 15l2 2 4-4"},
  visits: { label: '현장 방문', bg: '#ECF0DA', mid: '#D3DDA8', deep: '#4D5E14',
    fillPath: 'M12 21s7-6 7-11.5a7 7 0 0 0-14 0C5 15 12 21 12 21z',
    strokePath: 'M12 21s7-6 7-11.5a7 7 0 0 0-14 0C5 15 12 21 12 21z M12 14.5v-3 M12 11.5c0-2.4 1.4-3.8 3.6-3.8-.1 2.4-1.4 3.8-3.6 3.8z M12 12.6c-.1-1.6-1.2-2.6-2.9-2.6.1 1.6 1.1 2.6 2.9 2.6z' },
  inventory: { label: '재고', bg: '#F7ECD9', mid: '#ECD09D', deep: '#8A5A10',
    fillPath: 'M12 3 20 7.5 12 12 4 7.5z',
    strokePath: 'M12 3 20 7.5v9L12 21l-8-4.5v-9z M4 7.5 12 12l8-4.5 M12 12v9 M8 5.3l8 4.5' },
  purchase: { label: '매입', bg: '#F6E4E4', mid: '#E8BEC2', deep: '#8E2F38',
    fillPath: 'M4.5 6h8A1.5 1.5 0 0 1 14 7.5V16H3V7.5A1.5 1.5 0 0 1 4.5 6z',
    strokePath: 'M3 16V7.5A1.5 1.5 0 0 1 4.5 6h8A1.5 1.5 0 0 1 14 7.5V16 M14 9.5h3.6l3 3.3V16 M3 16h2.4 M9.6 16h3.8 M18.6 16h2 M5.7 17.3a1.8 1.8 0 1 0 3.6 0 1.8 1.8 0 1 0-3.6 0 M15.2 17.3a1.8 1.8 0 1 0 3.6 0 1.8 1.8 0 1 0-3.6 0' },
  tasks: { label: '업무', bg: '#E8EAEE', mid: '#CBD1DA', deep: '#34404F',
    fillPath: 'M6.5 4h11A1.5 1.5 0 0 1 19 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 18.5v-13A1.5 1.5 0 0 1 6.5 4z',
    strokePath: 'M6.5 4h11A1.5 1.5 0 0 1 19 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 18.5v-13A1.5 1.5 0 0 1 6.5 4z M8 9.3l1.4 1.4 2.5-2.5 M8 14.8l1.4 1.4 2.5-2.5 M13.6 9.6h2.6 M13.6 15.1h2.6' },
  docs: { label: '문서', bg: '#E1EEF2', mid: '#B8D7E0', deep: '#1D5866',
    fillPath: 'M3 10h18v7.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z',
    strokePath: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l2 2h8.8A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z M3 10h18' },
  hr: { label: '인사', bg: '#EEE8F4', mid: '#D5C8E8', deep: '#5A3F7D',
    fillPath: 'M9 9.3a2 2 0 1 1 0 4 2 2 0 0 1 0-4z',
    strokePath: 'M5.5 6h13A1.5 1.5 0 0 1 20 7.5v10a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5v-10A1.5 1.5 0 0 1 5.5 6z M9 9.3a2 2 0 1 1 0 4 2 2 0 0 1 0-4z M6.6 16.6c.5-1.4 1.3-2.1 2.4-2.1s1.9.7 2.4 2.1 M14 10.5h3.4 M14 13.5h3.4 M10 6V4.5h4V6' },
  expenses: { label: '경비', bg: '#F2EEDB', mid: '#E0D5A3', deep: '#6D5C17',
    fillPath: 'M6 3.5h12v17l-2-1.4-2 1.4-2-1.4-2 1.4-2-1.4-2 1.4z',
    strokePath: 'M6 3.5h12v17l-2-1.4-2 1.4-2-1.4-2 1.4-2-1.4-2 1.4z M9 8h6 M9 11.5h6 M9 15h3.5' },
  grants: { label: '지원사업', bg: '#F5EDDC', mid: '#E6D3AA', deep: '#8A6A2E',
    fillPath: 'M12 4a5 5 0 1 1 0 10 5 5 0 0 1 0-10z',
    strokePath: 'M12 4a5 5 0 1 1 0 10 5 5 0 0 1 0-10z M9.3 13.2 8.2 20.5l3.8-2 3.8 2-1.1-7.3 M12 6.6l.9 1.8 2 .3-1.45 1.4.35 2L12 11.2l-1.8.9.35-2-1.45-1.4 2-.3z' },
  settings: { label: '설정', bg: '#EBEBED', mid: '#D0D0D5', deep: '#3A3A3F',
    fillPath: 'M13 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0z M7 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0z M15 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0z',
    strokePath: 'M4 7h9 M17 7h3 M4 12h3 M11 12h9 M4 17h11 M19 17h1 M13 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M7 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M15 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0' }
} as const;

export type AppKey = keyof typeof appIcons;

export function AppIcon({ app, size = 64, dim = false }: { app: AppKey; size?: number; dim?: boolean }) {
  const icon = appIcons[app];
  const glyphSize = Math.round(size * 0.56);
  return <span role="img" aria-label={icon.label} className="erp-app-glyph" style={{
    display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0,
    width: `var(--erp-glyph-size, ${size}px)`, height: `var(--erp-glyph-size, ${size}px)`,
    borderRadius: `var(--erp-glyph-radius, ${Math.round(size * 0.26)}px)`,
    backgroundColor: dim ? "#EFEFF1" : icon.bg, boxShadow: "inset 0 0 0 1px rgb(0 0 0 / 5%)",
  }}>
    <svg width={glyphSize} height={glyphSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d={icon.fillPath} fill={dim ? "#DADADF" : icon.mid} />
      <path d={icon.strokePath} stroke={dim ? "#8E8E93" : icon.deep} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  </span>;
}
