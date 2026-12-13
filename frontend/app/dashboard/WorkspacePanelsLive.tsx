"use client";
import TrackerWorkspace, { type ReviewCounts } from "../tracker/TrackerWorkspace";

import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ArrowRight,
  ArrowUpDown,
  Bookmark,
  Briefcase,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ClipboardList,
  FileText,
  Flame,
  LayoutGrid,
  MapPin,
  Search,
  Target,
} from "lucide-react";
import { getSupabaseClient } from "../../lib/supabaseClient";
import { normaliseAppError } from "../../lib/actionState";
import { inferAustralianPostcode, normaliseAustralianPostcode } from "../../lib/australianPostcode";
import { savePendingIntent, type PendingIntentV1 } from "../../lib/pendingIntent";
import { AGENT_TEMPLATES, careAgentForSlug, type CalsieAgent } from "../../lib/careAgents";
import BuildResumePanel from "./BuildResumePanel";
import GmailPanel from "./GmailPanel";
import OverviewDashboard from "./OverviewDashboard";
import ProfilePanel, { type ProfileResumeSignals, type ProfileRow } from "./ProfilePanel";
import ResumePreviewPanel from "./ResumePreviewPanel";
import WorkspacePanels from "./WorkspacePanels";
import { isCampaignRunning, templateCategoryAccent, templateCategoryIcon, type CampaignTemplate, type WorkspaceTab } from "./workspace-data";

const SAVED_TEMPLATES_KEY = "calsie:saved-templates";

type BaseProps = ComponentProps<typeof WorkspacePanels>;
type Props = BaseProps & {
  onReviewCounts: (counts: ReviewCounts) => void;
  ownedAgents: CalsieAgent[];
  onOpenOwnedAgent: (agent: CalsieAgent) => void;
  approvedCount: number;
  passedCount: number;
  purchasedTemplate?: CampaignTemplate | null;
  pendingIntent: PendingIntentV1 | null;
  userHint: string;
  greetingName: string;
  /* Profile panel. `userHint` is already the signed-in user's id, so it is
     reused rather than passing the same value under a second name. */
  accountEmail: string;
  memberSince?: string | null;
  emailConfirmed: boolean;
  profile: ProfileRow | null;
  profileResumeSignals: ProfileResumeSignals;
  profileLoading: boolean;
  googleAvatarUrl: string | null;
  uploadedAvatarUrl: string;
  onPendingIntentChange: (intent: PendingIntentV1 | null) => void;
  onPendingIntentRestored: (intentId: string) => void;
  onOpenTracker: () => void;
  onBrowseTemplates: () => void;
  onOpenResumePanel: () => void;
  onRetryGmailStatus: () => void;
  onOpenGmailPanel: () => void;
  onOpenCampaignPanel: () => void;
  onNavigatePanel: (panel: WorkspaceTab) => void;
  /** Opens Browse Templates with that template's detail view already open. */
  onOpenTemplateDeepLink: (slug: string) => void;
  onLogout: () => void;
  onProfileChange: (patch: Partial<ProfileRow>) => void;
};

type Row = {
  id: string;
  slug: string;
  title: string;
  campaign_name: string;
  image_url: string | null;
  role: string;
  location: string;
  description: string;
  category: string;
  query_terms: string[];
  include_title_terms: string[];
  exclude_title_terms: string[];
  description_keywords: string[];
  job_types: string[];
  posted_within_days: number;
  price_amount: number;
  compare_at_price_amount: number | null;
  currency: string;
  price_label: string;
  pricing_features: string[];
  payment_required: boolean;
};

type PurchaseState = "not_purchased" | "processing" | "purchased_campaign_missing" | "purchased_campaign_ready" | "failed_or_expired";
type PurchaseStateResponse = {
  ok?: boolean;
  state?: PurchaseState;
  purchase_id?: string | null;
  campaign_id?: string | null;
  error?: string;
};

export function mapTemplate(row: Row): CampaignTemplate {
  const agent = careAgentForSlug(row.slug);
  return {
    id: row.id,
    slug: row.slug || undefined,
    title: agent?.title || row.title,
    campaignName: agent?.title || row.campaign_name || `${row.title} Campaign`,
    imageUrl: row.image_url,
    role: row.role,
    location: row.location,
    description: row.description,
    category: agent?.category || row.category,
    queryTerms: row.query_terms || [],
    includeTitleTerms: row.include_title_terms || [],
    excludeTitleTerms: row.exclude_title_terms || [],
    descriptionKeywords: row.description_keywords || [],
    jobTypes: row.job_types || [],
    postedWithinDays: row.posted_within_days || 30,
    priceAmount: row.price_amount || 0,
    compareAtPriceAmount: row.compare_at_price_amount,
    currency: row.currency || "aud",
    priceLabel: row.price_label || "one-time",
    pricingFeatures: row.pricing_features || [],
    paymentRequired: row.payment_required !== false,
  };
}

function formatMoney(amount: number, currency = "aud") {
  return new Intl.NumberFormat("en-AU", { style: "currency", currency: currency.toUpperCase(), maximumFractionDigits: amount % 100 === 0 ? 0 : 2 }).format(amount / 100);
}

function templateInitial(title: string) {
  return title.trim().charAt(0).toUpperCase() || "?";
}

// Local, always-available photos for the known template categories —
// used whenever a template has no image_url of its own yet, so the grid
// doesn't fall back to a bare monogram for templates we already have art
// for. A template's own uploaded image_url still takes priority.
const LOCAL_TEMPLATE_IMAGES: Array<[RegExp, string]> = [
  [/aged care|agecare/i, "/images/templates/agecare.jpg"],
  [/support worker|healthcare|ndis/i, "/images/templates/supportworker.jpg"],
  [/child ?care/i, "/images/templates/childcare.jpg"],
  [/community|caseworker|social care/i, "/images/templates/communityservice.jpg"],
  [/accounting|finance/i, "/images/templates/accounting.jpg"],
];

// Categories that still show as cards in the grid and stay searchable, but
// are left out of the filter chip row specifically.
const HIDDEN_FILTER_CATEGORIES = new Set(["Accounting"]);

function templateImage(item: CampaignTemplate): string | null {
  if (item.imageUrl) return item.imageUrl;
  const haystack = `${item.category} ${item.title}`;
  const match = LOCAL_TEMPLATE_IMAGES.find(([pattern]) => pattern.test(haystack));
  return match ? match[1] : null;
}

// Template descriptions come back from the CMS as one long block with no
// paragraph breaks. Once expanded, reflow it into short paragraphs at
// sentence boundaries so it reads as more than a single wall of text —
// purely presentational, the stored description itself is untouched.

function descriptionParagraphs(text: string, sentencesPerParagraph = 2): string[] {
  const sentences = text.match(/[^.!?]+[.!?]+(?:\s+|$)/g) || [text];
  const paragraphs: string[] = [];
  for (let i = 0; i < sentences.length; i += sentencesPerParagraph) {
    paragraphs.push(sentences.slice(i, i + sentencesPerParagraph).join("").trim());
  }
  return paragraphs.filter(Boolean);
}

export default function WorkspacePanelsLive(props: Props) {
  const router = useRouter();
  const templates = AGENT_TEMPLATES;
  const topTemplateIds: string[] = [];
  const [query, setQuery] = useState("");
  const [activeCategory, setActiveCategory] = useState("");
  const [sortAlpha, setSortAlpha] = useState(false);
  const [savedIds, setSavedIds] = useState<Set<string>>(() => new Set());
  const [selected, setSelected] = useState<CampaignTemplate | null>(null);
  const [agentView, setAgentView] = useState<"browse" | "owned">("browse");
  const [descriptionExpanded, setDescriptionExpanded] = useState(false);
  const [postcode, setPostcode] = useState("");
  const [postcodeTouched, setPostcodeTouched] = useState(false);
  const [checkoutNavigating, setCheckoutNavigating] = useState(false);
  const [checkoutError, setCheckoutError] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const intentIdRef = useRef("");
  const restoredIntentIdRef = useRef("");

  useEffect(() => {
    intentIdRef.current = props.pendingIntent?.type === "purchase_template" ? props.pendingIntent.id : "";
    if (props.pendingIntent || !restoredIntentIdRef.current) return;
    restoredIntentIdRef.current = "";
    setSelected(null);
    setPostcode("");
    setPostcodeTouched(false);
    setCheckoutError("");
  }, [props.pendingIntent]);

  useEffect(() => {
    const intent = props.pendingIntent;
    if (props.active !== "templates" || intent?.type !== "purchase_template" || restoredIntentIdRef.current === intent.id || templates.length === 0) return;
    const template = templates.find((item) => item.id === intent.templateId);
    if (!template) {
      setCheckoutError("The saved campaign template is no longer available. Your draft was kept so you can discard it or try again later.");
      return;
    }
    setSelected(template);
    setPostcode(intent.postcode || "");
    setPostcodeTouched(Boolean(intent.postcode));
    setCheckoutNavigating(false);
    setCheckoutError("");
    restoredIntentIdRef.current = intent.id;
    props.onPendingIntentRestored(intent.id);
  }, [props.active, props.onPendingIntentRestored, props.pendingIntent, templates]);

  // A template picked earlier in the same browser session (via a plain
  // click, not a saved checkout draft) used to stay selected forever once
  // set, since nothing cleared it — so leaving Templates for another tab
  // and coming back landed straight back on that review screen instead of
  // the browse list. Reset on every fresh entry into the tab, unless the
  // effect above is about to restore a genuine unclaimed checkout draft
  // (ref mutations run synchronously, so `restoredIntentIdRef` already
  // reflects that by the time this runs in the same pass).
  const prevActiveRef = useRef(props.active);
  useEffect(() => {
    const enteringTemplates = props.active === "templates" && prevActiveRef.current !== "templates";
    prevActiveRef.current = props.active;
    if (!enteringTemplates) return;
    const intent = props.pendingIntent;
    const hasUnrestoredIntent = intent?.type === "purchase_template" && restoredIntentIdRef.current !== intent.id;
    if (hasUnrestoredIntent) return;
    setSelected(null);
    setPostcode("");
    setPostcodeTouched(false);
    setCheckoutNavigating(false);
    setCheckoutError("");
  }, [props.active, props.pendingIntent]);

  // ?template=<slug> deep link, used by the topbar search. dashboardPanelPath
  // already retains and validates this param; until now nothing consumed it.
  // Runs after the reset effect above so it is not immediately cleared.
  const searchParams = useSearchParams();
  const templateParam = searchParams.get("template");
  useEffect(() => {
    if (props.active !== "templates" || !templateParam || templates.length === 0) return;
    const match = templates.find((item) => item.slug === templateParam || item.id === templateParam);
    if (!match || selected?.id === match.id) return;
    openTemplate(match);
    // openTemplate is stable for this purpose; re-running on every render
    // would fight the user closing the detail view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.active, templateParam, templates]);

  useEffect(() => {
    setDescriptionExpanded(false);
  }, [selected?.id]);

  // Save-for-later is a local, purely presentational affordance — it does
  // not touch campaigns/purchases, so plain localStorage is enough.
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(SAVED_TEMPLATES_KEY);
      if (raw) setSavedIds(new Set(JSON.parse(raw) as string[]));
    } catch {
      // Ignore unavailable/corrupt storage — saving just starts empty.
    }
  }, []);

  function toggleSaved(id: string) {
    setSavedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      try {
        window.localStorage.setItem(SAVED_TEMPLATES_KEY, JSON.stringify(Array.from(next)));
      } catch {
        // Ignore unavailable storage — the in-memory toggle still works this session.
      }
      return next;
    });
  }

  const categories = useMemo(() => Array.from(new Set(templates.map((item) => item.category))).sort((a, b) => a.localeCompare(b)), [templates]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = templates.filter((item) => (
      (!needle || `${item.title} ${item.campaignName} ${item.role} ${item.category} ${item.description}`.toLowerCase().includes(needle))
      && (!activeCategory || item.category === activeCategory)
    ));
    return sortAlpha ? [...filtered].sort((a, b) => a.title.localeCompare(b.title)) : filtered;
  }, [activeCategory, query, sortAlpha, templates]);

  const postcodeInfo = useMemo(() => inferAustralianPostcode(postcode.trim()), [postcode]);

  function persistTemplateIntent(item: CampaignTemplate, nextPostcode: string) {
    const saved = savePendingIntent({ id: intentIdRef.current || undefined, type: "purchase_template", returnPath: "/dashboard?panel=templates&restoreIntent=1", panel: "templates", templateId: item.id, templateSlug: item.slug, postcode: nextPostcode || undefined, currentStep: "review", intendedAction: "continue_to_checkout", userHint: props.userHint });
    if (!saved) return null;
    intentIdRef.current = saved.id;
    // Mark this draft as already applied to the view. It was just created
    // here by the user opening a template, so the restore effect below must
    // not treat it as a draft recovered from storage — doing so fired the
    // "your campaign draft has been restored" notice on every template
    // click, which is why discarding it never stuck.
    restoredIntentIdRef.current = saved.id;
    props.onPendingIntentChange(saved);
    return saved;
  }

  function openTemplate(item: CampaignTemplate) {
    setSelected(item);
    setPostcode("");
    setPostcodeTouched(false);
    setCheckoutNavigating(false);
    setCheckoutError("");
    persistTemplateIntent(item, "");
  }

  function selectAgent() {
    setPostcodeTouched(true);
    setCheckoutError("");
    if (!selected) return;
    if (postcode && !postcodeInfo.valid) return setCheckoutError("Enter a valid 4-digit Australian postcode, or leave it blank.");
    if (props.actionStates.useTemplate.status === "loading") return;
    props.onUseTemplate({ ...selected, location: postcodeInfo.valid ? postcodeInfo.label : "Australia" });
  }

  if (props.active === "overview") return <OverviewDashboard campaign={props.campaign} purchasedTemplate={props.purchasedTemplate} resumeReady={props.resumeReady} resumeName={props.resumeName} gmailReady={props.gmailReady} approvedCount={props.approvedCount} passedCount={props.passedCount} greetingName={props.greetingName} templates={templates} templatesLoading={loading && templates.length === 0} onOpenTemplate={(template) => props.onOpenTemplateDeepLink(template.slug || template.id)} onOpenTracker={props.onOpenTracker} onBrowseTemplates={props.onBrowseTemplates} onUpdateResume={props.onOpenResumePanel} onConnectGmail={props.onOpenGmailPanel} onSetUpCampaign={props.onOpenCampaignPanel} />;
  if (props.active === "resume") return <ResumePreviewPanel resumeReady={props.resumeReady} resumeName={props.resumeName} uploadState={props.actionStates.uploadResume} onResumeUpload={props.onResumeUpload} />;
  if (props.active === "buildResume") return <BuildResumePanel uploadState={props.actionStates.uploadResume} onResumeUpload={props.onResumeUpload} />;
  if (props.active === "gmail") return <GmailPanel onRetryStatus={props.onRetryGmailStatus} gmailReady={props.gmailReady} actionStates={props.actionStates} onConnectGmail={props.onConnectGmail} onRevokeGmail={props.onRevokeGmail} />;
  if (props.active === "profile") return (
    <ProfilePanel
      userId={props.userHint}
      email={props.accountEmail}
      memberSince={props.memberSince}
      emailConfirmed={props.emailConfirmed}
      profile={props.profile}
      profileResumeSignals={props.profileResumeSignals}
      profileLoading={props.profileLoading}
      googleAvatarUrl={props.googleAvatarUrl}
      uploadedAvatarUrl={props.uploadedAvatarUrl}
      campaign={props.campaign}
      purchasedTemplate={props.purchasedTemplate}
      resumeReady={props.resumeReady}
      resumeName={props.resumeName}
      gmailReady={props.gmailReady}
      approvedCount={props.approvedCount}
      passedCount={props.passedCount}
      actionStates={props.actionStates}
      onNavigate={props.onNavigatePanel}
      onToggleCampaign={props.onToggleCampaign}
      onConnectGmail={props.onConnectGmail}
      onRevokeGmail={props.onRevokeGmail}
      onLogout={props.onLogout}
      onProfileChange={props.onProfileChange}
    />
  );
  if (props.active === "approve") return <TrackerWorkspace key={`${props.campaign?.id || "none"}:${props.campaign?.status || "none"}`} embedded initialView="review" agentId={props.campaign?.id || ""} onCounts={props.onReviewCounts} />;
  if (props.active === "tracker") {
    const approvalMode = false;
    const status = props.campaign?.status || "Not configured";
    const running = isCampaignRunning(status);
    const paused = status === "paused";
    const statusClass = running ? "is-running" : paused ? "is-paused" : "is-idle";
    const statusText = running ? "Campaign running" : paused ? "Paused" : props.campaign ? "Agent selected" : status;
    return (
      <div className="ws-panel ws-tracker-panel">
        <header className="ws-panel-head ws-tracker-head">
          <div>
            <p className="ws-panel-eyebrow ws-panel-eyebrow-icon">
              {approvalMode ? <Flame size={13} strokeWidth={2.4} /> : <ClipboardList size={13} strokeWidth={2.4} />}
              {approvalMode ? "Approval queue" : "Calsie tracker"}
            </p>
            {approvalMode ? (
              <h1 className="ws-panel-title"><span className="ws-smash-accent">SMASH</span> OR PASS</h1>
            ) : (
              <h1 className="ws-panel-title">Application tracker</h1>
            )}
            <p className="ws-panel-sub">{approvalMode ? "Review matched jobs and choose Pass or Smash." : "Only jobs you Smash are added to this tracker."}</p>
          </div>
          <span className={`ws-status-pill ${statusClass}`}><i />{statusText}</span>
        </header>
        <div className="ws-tracker-frame-wrap">
          <iframe
            key={`${props.campaign?.id || "none"}:${status}:${approvalMode}`}
            className="ws-tracker-frame"
            src={`/tracker?embedded=1&view=${approvalMode ? "review" : "tracker"}&agent_id=${encodeURIComponent(props.campaign?.id || "")}`}
            title={approvalMode ? "Applix job approval queue" : "Applix application tracker"}
          />
        </div>
      </div>
    );
  }
  // The campaign panel gets the live list so it can offer a template picker
  // instead of only telling the user to go to Browse Templates.
  if (props.active !== "templates") return (
    <WorkspacePanels
      {...props}
      templates={templates}
      topTemplateIds={topTemplateIds}
      templatesLoading={loading && templates.length === 0}
      onOpenTemplate={(template) => props.onOpenTemplateDeepLink(template.slug || template.id)}
    />
  );

  const selectingAgent = props.actionStates.useTemplate.status === "loading";
  const ownedAgent = props.ownedAgents.find((agent) => agent.category === selected?.id);
  const buttonLabel = selectingAgent ? "Activating agent…" : ownedAgent ? "Open campaign" : "Choose agent";
  const buttonAction = ownedAgent ? () => props.onOpenOwnedAgent(ownedAgent) : selectAgent;

  return (
    <div className="ws-panel">
      {selected ? (
        <div className="ws-review-page">
          {/* Back sits above the page title, as the first thing on the
              page — not buried inside the card below the header, where it
              read as part of the card's content instead of navigation. */}
          <button type="button" className="ws-review-back" onClick={() => setSelected(null)}>
            <ChevronLeft size={17} strokeWidth={2.4} /> Back to agents
          </button>

          {/* No "Templates" eyebrow here — "Back to agents" already
              says which section this is, so the label was pure repetition. */}
          <header className="ws-panel-head ws-templates-hero">
            <h1 className="ws-panel-title">Agent details</h1>
            <p className="ws-panel-sub">Choose your agent, then set up its campaign. Payment is deferred.</p>
          </header>

          <div className="ws-review-card">
          {/* Compact identity row. The template photo is decorative here, so
              it is a small thumbnail rather than the full-width banner it
              used to be — that banner plus the long description pushed the
              campaign specs below the fold, and those specs are what the
              user is actually deciding on. */}
          <div className="ws-review-identity">
            {templateImage(selected) ? (
              <img className="ws-review-thumb" src={templateImage(selected) as string} alt="" />
            ) : (
              <div className="ws-review-thumb ws-review-thumb-placeholder">
                <span className="ws-placeholder-mark">{templateInitial(selected.title)}</span>
              </div>
            )}
            <div className="ws-review-identity-copy">
              <span className={`ws-template-tag ${templateCategoryAccent(selected.category)}`}>{selected.category}</span>
              <h2>{selected.title}</h2>
              <span className="ws-review-ready">
                <span className="ws-usage-check"><Check size={12} strokeWidth={3} /></span>
                {ownedAgent ? "Owned agent" : "Category agent"} · <strong>{selected.campaignName || selected.title}</strong>
              </span>
            </div>
          </div>

          {/* The decision-making detail, promoted directly under the title. */}
          <div className="ws-review-spec">
            <h3>What this campaign runs</h3>
            <div className="ws-recipe-grid">
              <div className="ws-recipe-item">
                <span className="ws-recipe-icon"><Search size={15} strokeWidth={2} /></span>
                <span><span>Search recipe</span><strong>Classified category job pool</strong></span>
              </div>
              <div className="ws-recipe-item">
                <span className="ws-recipe-icon"><Target size={15} strokeWidth={2} /></span>
                <span><span>Target role</span><strong>{selected.role}</strong></span>
              </div>
              <div className="ws-recipe-item">
                <span className="ws-recipe-icon"><MapPin size={15} strokeWidth={2} /></span>
                <span><span>Location</span><strong>{postcodeInfo.valid ? postcodeInfo.label : "Australia"}</strong></span>
              </div>
              <div className="ws-recipe-item">
                <span className="ws-recipe-icon"><CalendarDays size={15} strokeWidth={2} /></span>
                <span><span>Job source</span><strong>{selected.category} pool</strong></span>
              </div>
              <div className="ws-recipe-item">
                <span className="ws-recipe-icon"><Briefcase size={15} strokeWidth={2} /></span>
                <span><span>Job type</span><strong>{(selected.jobTypes || []).join(" / ") || "Not specified"}</strong></span>
              </div>
            </div>
          </div>

          {/* Background reading, demoted below the specs and collapsed. */}
          <div className="ws-review-section">
            <h3><FileText size={16} strokeWidth={2} /> About this sector</h3>
            {descriptionExpanded ? (
              <div className="ws-review-hero-desc">
                {descriptionParagraphs(selected.description).map((paragraph, index) => <p key={index}>{paragraph}</p>)}
              </div>
            ) : (
              <p className={`ws-review-hero-desc${selected.description.length > 320 ? " is-clamped" : ""}`}>{selected.description}</p>
            )}
            {selected.description.length > 320 ? (
              <button type="button" className={`ws-template-btn ws-read-more-btn${descriptionExpanded ? " is-expanded" : ""}`} onClick={() => setDescriptionExpanded((value) => !value)}>
                {descriptionExpanded ? "Read less" : "Read more"}<ChevronDown size={14} strokeWidth={2.4} />
              </button>
            ) : null}
          </div>

          {ownedAgent ? <div className="ws-review-section"><h3><CheckCircle2 size={16} /> Already in My Agents</h3><p>Your campaign and review history are saved. Payment deferred.</p><p>Saved location: {ownedAgent.preferences?.location || "Australia"}</p></div> : <div className="ws-review-section">
            <h3><MapPin size={16} strokeWidth={2} /> Choose campaign location</h3>
            <label className="ws-field ws-field-postcode" htmlFor="campaign-postcode">
              Australian postcode
              <input
                id="campaign-postcode"
                inputMode="numeric"
                autoComplete="postal-code"
                maxLength={4}
                value={postcode}
                disabled={selectingAgent}
                onBlur={() => setPostcodeTouched(true)}
                onChange={(event) => {
                  const nextPostcode = normaliseAustralianPostcode(event.target.value.trim());
                  setPostcode(nextPostcode);
                  setCheckoutError("");
                  persistTemplateIntent(selected, nextPostcode);
                }}
                placeholder="Example: 2141"
                aria-invalid={postcodeTouched && Boolean(postcode) && !postcodeInfo.valid}
                aria-describedby="campaign-postcode-message"
              />
            </label>
            <div id="campaign-postcode-message" aria-live="polite">
              {postcodeTouched && Boolean(postcode) && !postcodeInfo.valid ? <p className="ws-field-error">Enter a valid 4-digit Australian postcode.</p> : null}
              {postcodeInfo.valid ? <p className="ws-field-success">Detected location: {postcodeInfo.label}</p> : null}
            </div>
            <p className="ws-review-hint">Postcode-based campaigns show jobs in the detected state. Precise postcode and distance matching will come later. Leave this blank to browse Australia.</p>
          </div>}

          <div className="ws-review-section">
            <h3><CheckCircle2 size={16} strokeWidth={2} /> Included with this agent</h3>
            {(selected.pricingFeatures || []).length > 0 ? (
              <div className="ws-feature-list">
                {(selected.pricingFeatures || []).map((feature) => (
                  <div key={feature} className="ws-feature-item"><Check size={15} strokeWidth={2.6} />{feature}</div>
                ))}
              </div>
            ) : (
              /* This section previously rendered nothing at all when a
                 template's pricing_features came back empty (AgeCare's
                 row genuinely had []) — an empty heading with no content
                 below it read as a broken page, not an empty one. */
              <p className="ws-review-hint">Feature details for this template are being finalised — check back soon, or contact support for what's included.</p>
            )}
          </div>

          {checkoutError ? <div className="ws-panel-message ws-panel-message-alert" role="alert">{checkoutError}</div> : null}

          <div className="ws-checkout-bar">
            <div className="ws-checkout-meta">
              <span>Agent</span>
              <strong>{selected.campaignName || selected.title}</strong>
              <small>{ownedAgent ? "Owned · Payment deferred" : postcodeInfo.valid ? postcodeInfo.label : "Postcode optional"}</small>
            </div>
            <div className="ws-checkout-price" aria-label="Agent access">
              {selected.compareAtPriceAmount ? <span className="ws-checkout-price-was">{formatMoney(selected.compareAtPriceAmount, selected.currency)}</span> : null}
              <span className="ws-checkout-price-now">Payment deferred</span>
              <span className="ws-checkout-price-label">Activation available now</span>
            </div>
            <button type="button" className="ws-btn-primary" onClick={() => void buttonAction()} disabled={selectingAgent}>
              {buttonLabel}<ArrowRight size={15} strokeWidth={2.4} />
            </button>
          </div>
          </div>
        </div>
      ) : (
        <>
          <div className="ws-templates-top">
            <header className="ws-panel-head ws-templates-hero">
              <p className="ws-panel-eyebrow">Agents</p>
              <h1 className="ws-panel-title">Browse agents</h1>
              <p className="ws-panel-sub">Login and browsing are free. Choose Disability, Aged Care, or Childcare. Payments are deferred.</p>
            </header>

            <div className="ws-filter-row" aria-label="Agent views">
              <button type="button" className={`ws-filter-chip${agentView === "browse" ? " is-active" : ""}`} aria-pressed={agentView === "browse"} onClick={() => setAgentView("browse")}>Browse agents</button>
              <button type="button" className={`ws-filter-chip${agentView === "owned" ? " is-active" : ""}`} aria-pressed={agentView === "owned"} onClick={() => setAgentView("owned")}>My Agents ({props.ownedAgents.length})</button>
            </div>

            {agentView === "browse" ? <div className="ws-template-search">
              <Search size={18} strokeWidth={1.8} />
              <input id="template-search" aria-label="Search agents or job roles" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search agents or job roles" />
            </div> : null}

            {agentView === "browse" && categories.length > 1 ? (
              <div className="ws-filter-row">
                <button type="button" className={`ws-filter-chip${activeCategory ? "" : " is-active"}`} onClick={() => setActiveCategory("")}>
                  <LayoutGrid size={14} strokeWidth={2.2} /> All categories
                </button>
                {categories.filter((category) => !HIDDEN_FILTER_CATEGORIES.has(category)).map((category) => {
                  const CategoryIcon = templateCategoryIcon(category);
                  return (
                    <button type="button" key={category} className={`ws-filter-chip${activeCategory === category ? " is-active" : ""}`} onClick={() => setActiveCategory(category)}>
                      <CategoryIcon size={14} strokeWidth={2.2} /> {category}
                    </button>
                  );
                })}
                <button type="button" className={`ws-filter-chip${sortAlpha ? " is-active" : ""}`} onClick={() => setSortAlpha((value) => !value)}>
                  <ArrowUpDown size={14} strokeWidth={2.2} /> A–Z
                </button>
              </div>
            ) : null}
          </div>

          {error && <div className="ws-panel-message ws-panel-message-alert" role="alert">{error}</div>}

          {agentView === "owned" ? (
            props.ownedAgents.length === 0 ? <div className="ws-empty-state"><p className="ws-empty-state-title">No agents yet</p><p>Choose an agent to add it here. Payment is deferred.</p><button type="button" className="ws-btn-primary" onClick={() => setAgentView("browse")}>Browse agents</button></div> :
            <div className="ws-template-grid">
              {props.ownedAgents.map((agent) => {
                const definition = templates.find((item) => item.id === agent.category);
                return <article className="ws-template-card" key={agent.id}>
                  {definition?.imageUrl ? <img className="ws-template-card-image" src={definition.imageUrl} alt="" /> : null}
                  <span className="ws-template-tag">Owned · Payment deferred</span>
                  <h3>{agent.name}</h3>
                  <p>{agent.preferences?.location || "Australia"}</p>
                  <p>{agent.status === "active" ? "Campaign active" : agent.status === "paused" ? "Campaign paused" : "Ready to set up"}</p>
                  <div className="ws-template-foot"><button type="button" className="ws-template-btn" onClick={() => props.onOpenOwnedAgent(agent)}>Open campaign<ArrowRight size={14} /></button></div>
                </article>;
              })}
            </div>
          ) : loading ? (
            <div className="ws-template-grid" aria-hidden="true">
              {Array.from({ length: 6 }, (_, index) => (
                <div className="ws-template-card ws-template-card-skeleton" key={index}>
                  <div className="ws-skeleton ws-skeleton-image" />
                  <div className="ws-skeleton ws-skeleton-tag" />
                  <div className="ws-skeleton ws-skeleton-title" />
                  <div className="ws-skeleton ws-skeleton-line" />
                  <div className="ws-skeleton ws-skeleton-line ws-skeleton-line-short" />
                </div>
              ))}
            </div>
          ) : visible.length === 0 ? (
            <div className="ws-empty-state">
              <p className="ws-empty-state-title">No agents match that search</p>
              <p className="ws-empty-state-text">Try a different role or keyword, or use the custom campaign option instead.</p>
            </div>
          ) : (
            <div className="ws-template-grid">
              {visible.map((item) => {
                const cardImage = templateImage(item);
                const accent = templateCategoryAccent(item.category);
                const CategoryIcon = templateCategoryIcon(item.category);
                const saved = savedIds.has(item.id);
                return (
                  <article className="ws-template-card" key={item.id} onClick={() => openTemplate(item)}>
                    <div className="ws-template-card-media">
                      {cardImage ? (
                        <img className="ws-template-card-image" src={cardImage} alt={item.title} />
                      ) : (
                        <div className="ws-template-card-image ws-template-card-image-placeholder">
                          <span className="ws-placeholder-mark">{templateInitial(item.title)}</span>
                        </div>
                      )}
                      <button
                        type="button"
                        className={`ws-card-bookmark${saved ? " is-saved" : ""}`}
                        aria-pressed={saved}
                        aria-label={saved ? `Remove ${item.title} from saved templates` : `Save ${item.title} for later`}
                        onClick={(event) => { event.stopPropagation(); toggleSaved(item.id); }}
                      >
                        <Bookmark size={15} strokeWidth={2.2} fill={saved ? "currentColor" : "none"} />
                      </button>
                      <span className={`ws-card-category-badge ${accent}`}><CategoryIcon size={17} strokeWidth={2} /></span>
                    </div>
                    <span className={`ws-template-tag ${accent}`}>{item.category}</span>
                    <h3>{item.title}</h3>
                    <p>{item.description}</p>
                    <div className="ws-template-foot">
                      <span className="ws-template-usage">{props.ownedAgents.some((agent) => agent.category === item.id) ? "Owned · Payment deferred" : `${item.role} · Choose postcode`}</span>
                      {/* Kept as a real button so the card stays reachable by
                          keyboard now that the click target is the whole
                          article; stopPropagation avoids a double open. */}
                      <button type="button" className="ws-template-btn" onClick={(event) => { event.stopPropagation(); openTemplate(item); }}>Review agent<ArrowRight size={14} strokeWidth={2.4} /></button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
