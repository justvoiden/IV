import { Icon } from "@opencode/ui/icon"

export type CountryCode = "" | "BE" | "DE" | "NL" | "GB" | "CH" | "FR" | "JP" | "US"

export const EGRESS_COUNTRIES: readonly { code: CountryCode; name: string }[] = [
  { code: "", name: "Auto" },
  { code: "BE", name: "Belgium" },
  { code: "DE", name: "Germany" },
  { code: "NL", name: "Netherlands" },
  { code: "GB", name: "United Kingdom" },
  { code: "CH", name: "Switzerland" },
  { code: "FR", name: "France" },
  { code: "JP", name: "Japan" },
  { code: "US", name: "United States" },
]

/** Crisp vector country flags (Windows does not render Unicode regional-indicator flag emoji). */
export function CountryFlag(props: { code: CountryCode }) {
  return (
    <span class="inline-flex h-3 w-4 shrink-0 items-center justify-center">
      {renderFlag(props.code)}
    </span>
  )
}

function renderFlag(code: CountryCode) {
  switch (code) {
    case "":
      return <Icon name="globe" size="small" class="shrink-0 text-v2-icon-icon-muted" />
    case "BE":
      return (
        <svg data-slot="egress-flag" width="16" height="11" viewBox="0 0 18 12" aria-hidden="true">
          <rect width="6" height="12" fill="#000000" />
          <rect x="6" width="6" height="12" fill="#FDDA24" />
          <rect x="12" width="6" height="12" fill="#EF3340" />
        </svg>
      )
    case "DE":
      return (
        <svg data-slot="egress-flag" width="16" height="11" viewBox="0 0 18 12" aria-hidden="true">
          <rect width="18" height="4" fill="#000000" />
          <rect y="4" width="18" height="4" fill="#DD0000" />
          <rect y="8" width="18" height="4" fill="#FFCE00" />
        </svg>
      )
    case "NL":
      return (
        <svg data-slot="egress-flag" width="16" height="11" viewBox="0 0 18 12" aria-hidden="true">
          <rect width="18" height="4" fill="#AE1C28" />
          <rect y="4" width="18" height="4" fill="#FFFFFF" />
          <rect y="8" width="18" height="4" fill="#21468B" />
        </svg>
      )
    case "FR":
      return (
        <svg data-slot="egress-flag" width="16" height="11" viewBox="0 0 18 12" aria-hidden="true">
          <rect width="6" height="12" fill="#002395" />
          <rect x="6" width="6" height="12" fill="#FFFFFF" />
          <rect x="12" width="6" height="12" fill="#ED2939" />
        </svg>
      )
    case "CH":
      return (
        <svg data-slot="egress-flag" width="16" height="11" viewBox="0 0 18 12" aria-hidden="true">
          <rect width="18" height="12" fill="#D52B1E" />
          <rect x="7.5" y="2.5" width="3" height="7" fill="#FFFFFF" />
          <rect x="5.5" y="4.5" width="7" height="3" fill="#FFFFFF" />
        </svg>
      )
    case "JP":
      return (
        <svg data-slot="egress-flag" width="16" height="11" viewBox="0 0 18 12" aria-hidden="true">
          <rect width="18" height="12" fill="#FFFFFF" />
          <circle cx="9" cy="6" r="3.2" fill="#BC002D" />
        </svg>
      )
    case "GB":
      return (
        <svg data-slot="egress-flag" width="16" height="11" viewBox="0 0 18 12" aria-hidden="true">
          <rect width="18" height="12" fill="#012169" />
          <path d="M0 0L18 12M18 0L0 12" stroke="#FFFFFF" stroke-width="2.2" />
          <path d="M0 0L18 12M18 0L0 12" stroke="#C8102E" stroke-width="1" />
          <path d="M9 0V12M0 6H18" stroke="#FFFFFF" stroke-width="3.2" />
          <path d="M9 0V12M0 6H18" stroke="#C8102E" stroke-width="1.8" />
        </svg>
      )
    case "US":
      return (
        <svg data-slot="egress-flag" width="16" height="11" viewBox="0 0 18 12" aria-hidden="true">
          <rect width="18" height="12" fill="#FFFFFF" />
          <rect y="0" width="18" height="1.5" fill="#B22234" />
          <rect y="3" width="18" height="1.5" fill="#B22234" />
          <rect y="6" width="18" height="1.5" fill="#B22234" />
          <rect y="9" width="18" height="1.5" fill="#B22234" />
          <rect width="8" height="6.5" fill="#3C3B6E" />
        </svg>
      )
  }
}
