import { LitElement, html, css, PropertyValues } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { property, state } from "lit/decorators.js";
import { HassEntity } from "home-assistant-js-websocket";
import memoizeOne from "memoize-one";
import {
  mdiClose,
  mdiDotsVertical,
  mdiSwapHorizontal,
  mdiToggleSwitchOutline,
} from "@mdi/js";
import {
  LovelaceCard,
  LovelaceCardConfig,
  HomeAssistant,
  computeDomain,
  Schema,
} from "./ha";
import {
  compareByFriendlyName,
  isEntityActive,
  typeKey,
  createCardElement,
  createCardElementSynchronous,
  ensureHelpersLoaded,
} from "./helpers";
import {
  computeLabelCallback,
  entitiesIn,
  translateEntityState,
} from "./translations";
import { getTranslation, TranslationKey } from "./translations-data";
import { CONTROLLABLE_DOMAINS, DOMAIN_FEATURES } from "./const";
import { toggleDomain } from "./card-actions";
import { StatusCard } from "./card";
import { PopupCardConfigCache, CardElementCache } from "./ha/types";

abstract class StatusCardDialogBase extends LitElement {
  @property({ type: Boolean }) public open = false;
  private _closePromise?: Promise<boolean>;
  private _closeResolve?: (closed: boolean) => void;

  protected _onClosedCleanup(): void {}

  protected _dispatchClosedEvents(): void {
    this.dispatchEvent(
      new CustomEvent("dialog-closed", {
        bubbles: true,
        composed: true,
        detail: { dialog: this.localName },
      })
    );
  }

  protected _resolveClose(): void {
    const resolve = this._closeResolve;
    this._closePromise = undefined;
    this._closeResolve = undefined;
    resolve?.(true);
  }

  public closeDialog(): Promise<boolean> | boolean {
    if (this._closePromise) return this._closePromise;
    if (!this.open) return true;

    const dialog = this.renderRoot.querySelector("ha-adaptive-dialog");
    if (!dialog) {
      this.open = false;
      this._onClosedCleanup();
      this._dispatchClosedEvents();
      return true;
    }

    this._closePromise = new Promise<boolean>((resolve) => {
      this._closeResolve = resolve;
    });
    this.open = false;
    return this._closePromise;
  }

  protected _close = () => {
    this.closeDialog();
  };

  protected _onDialogClosed = (ev: Event) => {
    const target = ev.target as HTMLElement | null;
    if (target && target.tagName !== "HA-ADAPTIVE-DIALOG") {
      return;
    }
    this.open = false;
    this._onClosedCleanup();
    this._dispatchClosedEvents();
    this._resolveClose();
  };

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._resolveClose();
  }
}

export class StatusCardPopup extends StatusCardDialogBase {
  @property({ type: String }) public title = "";
  @property({ type: String }) public selectedDomain?: string;
  @property({ type: String }) public selectedDeviceClass?: string;
  @property({ type: String }) public content = "";
  set hass(value: HomeAssistant | undefined) {
    const old = this._hass;
    // Since 2027.1 hass.states is a live getter: pin it, so old and new differ.
    if (value && Object.getOwnPropertyDescriptor(value, "states")?.get) {
      this._statesFromContext = true;
      value = { ...value };
    }
    this._hass = value;
    if (this.hasUpdated && old !== value) {
      this._updateCardsHass();
    }
    this.requestUpdate("hass", old);
  }
  get hass(): HomeAssistant | undefined {
    return this._hass;
  }
  private _hass?: HomeAssistant;
  private _statesFromContext = false;
  @property({ attribute: false }) public card!: StatusCard;
  @state() public _showAll = false;
  @state() public selectedGroup?: number;
  private _cardEls: Map<string, HTMLElement> = new Map();
  private _lastEntityIds: string[] = [];
  private _activeEntities: HassEntity[] = [];
  private _allEntities: HassEntity[] = [];
  private _currentEntitiesCache: HassEntity[] = [];
  private _opener: HTMLElement | null = null;

  public async showDialog(params: {
    title?: string;
    hass: HomeAssistant;
    entities?: HassEntity[];
    allEntities?: HassEntity[];
    content?: string;
    selectedDomain?: string;
    selectedDeviceClass?: string;
    selectedGroup?: number;
    card?: StatusCard;
    initialShowAll?: boolean;
    opener?: HTMLElement;
  }): Promise<void> {
    this.title = params.title ?? this.title;
    this.hass = params.hass;
    this._opener = params.opener ?? null;
    this._activeEntities = params.entities ?? [];
    this._allEntities = params.allEntities ?? [];
    if (!params.allEntities || params.allEntities.length === 0) {
      this._allEntities = this._activeEntities;
    }

    if (params.content !== undefined) this.content = params.content;
    this.selectedDomain = params.selectedDomain;
    this.selectedDeviceClass = params.selectedDeviceClass;
    this.selectedGroup = params.selectedGroup;
    this.card = params.card as StatusCard;
    this._cardEls.clear();
    this._showAll = params.initialShowAll ?? false;
    // Reopened while closing: false would make HA track this dialog twice.
    this._resolveClose();
    this.open = true;
    this._subscribeEntityStates();
    await ensureHelpersLoaded();
    if (!customElements.get("hui-tile-card")) {
      try {
        await customElements.whenDefined("hui-tile-card");
      } catch (e) {
        console.debug("status-card: hui-tile-card not defined", e);
      }
    }
    this.requestUpdate();
    await this.updateComplete;

    // Targeted reset to clear leaked transforms from ha-bottom-sheet (swipe actions)
    const ad = this.renderRoot.querySelector("ha-adaptive-dialog");
    if (ad && ad.shadowRoot) {
      const bs = ad.shadowRoot.querySelector("ha-bottom-sheet") as HTMLElement;
      if (bs) {
        bs.style.removeProperty("--dialog-transform");
        bs.style.removeProperty("--dialog-transition");
      }
    }
  }

  private _handleMoreInfo = (ev: CustomEvent) => {
    if (this._opener) {
      ev.stopPropagation();
      const event = new CustomEvent("hass-more-info", {
        bubbles: true,
        composed: true,
        detail: ev.detail,
      });
      this._opener.dispatchEvent(event);
    }
  };


  protected _onClosedCleanup(): void {
    this._unsubscribeEntityStates();
    this._cardEls.clear();
    this._currentEntitiesCache = [];
    this._popupCardConfigCache.clear();
    this._cardElementCache.clear();
  }

  private _statesSubscription?: { active: boolean; unsubscribe?: () => void };

  // Since Home Assistant 2027.1, the dialog manager no longer sets a new hass
  // when an entity state changes. The new states come from the frontend's
  // "states" context instead. Older versions keep setting a new hass on every
  // state change, so they need no subscription.
  private _subscribeEntityStates(): void {
    if (!this._statesFromContext || this._statesSubscription) return;
    // HA keeps closed dialogs connected, so only subscribe while open.
    if (!this.open || !this.isConnected) return;
    const subscription: { active: boolean; unsubscribe?: () => void } = {
      active: true,
    };
    this._statesSubscription = subscription;
    const request = new Event("context-request", {
      bubbles: true,
      composed: true,
    }) as Event & Record<string, unknown>;
    request.context = "states";
    request.contextTarget = this;
    request.subscribe = true;
    request.callback = (
      states: HomeAssistant["states"] | undefined,
      unsubscribe?: () => void
    ) => {
      if (!subscription.active) {
        unsubscribe?.();
        return;
      }
      if (subscription.unsubscribe && subscription.unsubscribe !== unsubscribe) {
        subscription.unsubscribe();
      }
      subscription.unsubscribe = unsubscribe;
      const hass = this.hass;
      if (!hass || !states || hass.states === states) return;
      this.hass = { ...hass, states };
    };
    this.dispatchEvent(request);
  }

  private _unsubscribeEntityStates(): void {
    const subscription = this._statesSubscription;
    if (!subscription) return;
    this._statesSubscription = undefined;
    subscription.active = false;
    subscription.unsubscribe?.();
  }

  connectedCallback(): void {
    super.connectedCallback();
    this._subscribeEntityStates();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._onClosedCleanup();
  }

  private _getPopupCardConfig(entity: HassEntity) {
    const card = this.card;

    if (this.selectedGroup !== undefined && card._config.content?.[this.selectedGroup]) {
      const groupId = card._config.content[this.selectedGroup];
      
      const customization = card.getCustomizationForType(groupId);

      if (customization?.popup_card) {
        return {
          ...customization.popup_card,
          entity: entity.entity_id,
        } as LovelaceCardConfig;
      }
    }

    const domainFromEntity = computeDomain(entity.entity_id);
    const domain = this.selectedDomain || domainFromEntity;
    const deviceClass = this.selectedDomain
      ? this.selectedDeviceClass
      : this.hass?.states?.[entity.entity_id]?.attributes?.device_class;

    const key = typeKey(domain, deviceClass);
    const customization =
      typeof card?.getCustomizationForType === "function"
        ? card.getCustomizationForType(key)
        : undefined;
    const popupCard = customization?.popup_card;
    const resolvedType: string =
      (popupCard && typeof popupCard.type === "string" && popupCard.type) ||
      "tile";
    const baseOptions =
      resolvedType === "tile" ? DOMAIN_FEATURES[domainFromEntity] ?? {} : {};
    let overrideOptions: Record<string, unknown> = {};
    if (popupCard && typeof popupCard === "object") {
      const { type: _omitType, entity: _omitEntity, ...rest } = popupCard;
      overrideOptions = rest;
    } else {
      overrideOptions = {};
    }
    const finalConfig = {
      type: resolvedType,
      entity: entity.entity_id,
      ...baseOptions,
      ...overrideOptions,
    } as LovelaceCardConfig;

    const hash = this._configHash(finalConfig);
    const cache = this._popupCardConfigCache.get(entity.entity_id);
    if (cache && cache.hash === hash) {
      return cache.config;
    }
    this._popupCardConfigCache.set(entity.entity_id, {
      hash,
      config: finalConfig,
    });
    return finalConfig;
  }
  protected shouldUpdate(changedProps: PropertyValues): boolean {
    if (!this.open) {
      return changedProps.has("open");
    }

    const domainChanged =
      changedProps.has("selectedDomain") ||
      changedProps.has("selectedDeviceClass") ||
      changedProps.has("selectedGroup") ||
      changedProps.has("_showAll");

    if (changedProps.has("hass")) {
      const oldHass = changedProps.get("hass") as HomeAssistant;
      const newHass = this.hass;

      if (
        !newHass ||
        !oldHass ||
        oldHass.themes !== newHass.themes ||
        oldHass.language !== newHass.language ||
        oldHass.localize !== newHass.localize ||
        this._hasRelevantStateChanged(oldHass, newHass)
      ) {
        this._currentEntitiesCache = this._getCurrentEntities();
        const currentIds = this._currentEntitiesCache
          .map((e) => e.entity_id)
          .sort();
        const lastIds = (this._lastEntityIds || []).slice().sort();
        const same =
          currentIds.length === lastIds.length &&
          currentIds.every((id, i) => id === lastIds[i]);
        return !same;
      }
      return false;
    }

    if (domainChanged) {
      this._currentEntitiesCache = this._getCurrentEntities();
    }

    return true;
  }

  private _hasRelevantStateChanged(
    oldHass: HomeAssistant,
    newHass: HomeAssistant
  ): boolean {
    for (const entity of this._allEntities) {
      if (
        oldHass.states[entity.entity_id] !== newHass.states[entity.entity_id]
      ) {
        return true;
      }
    }
    return false;
  }

  private _updateCardsHass(): void {
    if (!this.hass) return;
    this._cardEls.forEach((el) => {
      if ((el as LovelaceCard).hass !== this.hass) {
        try {
          (el as LovelaceCard).hass = this.hass;
        } catch (e) {
          console.debug("status-card: Failed to set hass on card element", e);
        }
      }
    });
  }

  private _getOrCreateCard(entity: HassEntity): HTMLElement {
    const id = entity.entity_id;
    const cfg = this._getPopupCardConfig(entity);
    const hash = this._configHash(cfg);
    const cached = this._cardElementCache.get(id);
    if (cached && cached.hash === hash) {
      (cached.el as LovelaceCard).hass = this.hass;
      this._cardEls.set(id, cached.el);
      return cached.el;
    }

    const syncEl = createCardElementSynchronous(this.hass!, cfg);
    if (syncEl) {
      if ((syncEl as LovelaceCard).hass !== this.hass) {
        (syncEl as LovelaceCard).hass = this.hass;
      }
      this._cardEls.set(id, syncEl);
      this._cardElementCache.set(id, { hash, el: syncEl });
      return syncEl;
    }

    const placeholder = document.createElement("div");
    placeholder.classList.add("card-placeholder");
    placeholder.setAttribute("data-hui-card", "");
    this._cardEls.set(id, placeholder);
    createCardElement(this.hass!, cfg).then((el) => {
      try {
        const current = this._cardEls.get(id);
        if (current === placeholder) {
          placeholder.replaceWith(el);
          this._cardEls.set(id, el);
          this._cardElementCache.set(id, { hash, el: el });
        }
        (el as LovelaceCard).hass = this.hass;
      } catch (e) {
        console.debug("status-card: Failed to create popup card for entity:", id, e);
      }
    });
    this._cardElementCache.set(id, { hash, el: placeholder });
    return placeholder;
  }

  protected willUpdate(changedProps: PropertyValues): void {
    super.willUpdate(changedProps);
    if (
      changedProps.has("open") ||
      changedProps.has("hass") ||
      changedProps.has("selectedDomain") ||
      changedProps.has("selectedGroup") ||
      changedProps.has("_showAll")
    ) {
      this._entities = this._currentEntitiesCache.length > 0
        ? this._currentEntitiesCache
        : this._getCurrentEntities();
    }
  }

  @state() private _entities: HassEntity[] = [];

  private _getUpdatedEntity(entity: HassEntity): HassEntity {
    return this.hass?.states[entity.entity_id] || entity;
  }

  // Same rule as the card tile: filters the popup and drives "sort by state".
  // Inversion belongs to a domain tile, so smart group popups ignore it.
  private _isEntityActive(entity: HassEntity): boolean {
    const domain = this.selectedDomain || computeDomain(entity.entity_id);
    const deviceClass =
      this.selectedDeviceClass || entity.attributes.device_class;
    const isInverted =
      !!this.selectedDomain &&
      this.card?.getCustomizationForType?.(typeKey(domain, deviceClass))
        ?.invert === true;

    return isEntityActive(entity, domain, deviceClass, isInverted);
  }

  private _getCurrentEntities(): HassEntity[] {
    if (!this.hass)
      return this._showAll ? this._allEntities : this._activeEntities;

    if (this._showAll) {
      return this._allEntities.map((e) => this._getUpdatedEntity(e));
    }

    if (this.selectedGroup !== undefined) {
      return this._activeEntities.map((e) => this._getUpdatedEntity(e));
    }

    const updatedAll = this._allEntities.map((e) => this._getUpdatedEntity(e));
    return updatedAll.filter((e) => this._isEntityActive(e));
  }

  private toggleAllOrOn(): void {
    this._showAll = !this._showAll;
  }

  public computeLabel = (
    schema: Schema,
    domain?: string,
    deviceClass?: string
  ): string => {
    if (!this.hass || !schema) return schema?.name || "";
    return computeLabelCallback(this.hass, schema, domain, deviceClass);
  };

  private _handleMenuAction(e: CustomEvent) {
    const action = (e.detail.item as HTMLElement & { action?: string })?.action;
    if (action === "toggle_domain") {
        this.handleAskToggleDomain();
    } else if (action === "toggle_all") {
        this.handleAskToggleAll();
    }
  }

  private handleAskToggleDomain() {
    const dialogTag = "status-card-popup-confirmation";
    this.dispatchEvent(
      new CustomEvent("show-dialog", {
        detail: {
          dialogTag,
          dialogImport: () => customElements.whenDefined(dialogTag),
          dialogParams: {
            hass: this.hass,
            card: this.card,
            selectedDomain: this.selectedDomain,
            selectedDeviceClass: this.selectedDeviceClass,
          },
        },
        bubbles: true,
        composed: true,
      })
    );
  }

  private handleAskToggleAll() {
    this.toggleAllOrOn();
  }

  private toggleArea(areaId: string): void {
    if (!this.hass) return;
    const domain = this.selectedDomain;
    if (!domain) return;

    const areaEntities = this._entities.filter(
      (e) => this.getAreaForEntity(e) === areaId
    );
    if (areaEntities.length === 0) return;

    toggleDomain(this.hass, areaEntities, domain);
  }

  private getAreaForEntity(entity: HassEntity): string {
    const entry = this.hass?.entities[entity.entity_id];
    if (entry) {
      if (entry.area_id) {
        return entry.area_id;
      }
      if (entry.device_id) {
        const device = this.hass?.devices[entry.device_id];
        if (device && device.area_id) {
          return device.area_id;
        }
      }
    }
    return "unassigned";
  }

  private get _isToggleableDomain(): boolean {
    const domain = this.selectedDomain;
    if (!domain) return false;
    if (domain.includes(".")) return false;
    return CONTROLLABLE_DOMAINS.includes(domain);
  }

  private _getDomainToggleLabel(inverted: boolean): string {
    const domain = this.selectedDomain;
    if (!domain) {
      return inverted
        ? this.hass!.localize("ui.card.common.turn_on")
        : this.hass!.localize("ui.card.common.turn_off");
    }
    const prefix = inverted ? "on" : "off";
    const key = CONTROLLABLE_DOMAINS.includes(domain)
      ? `${prefix}_${domain}`
      : `toggle_${prefix}`;
    return getTranslation(key as TranslationKey, this.hass!.locale.language);
  }

  private _getDomainAreaToggleLabel(areaName: string): string {
    const domain = this.selectedDomain;
    const key =
      domain && CONTROLLABLE_DOMAINS.includes(domain)
        ? `area_${domain}`
        : "area_all";
    return getTranslation(key as TranslationKey, this.hass!.locale.language)
      .replace("{area}", areaName);
  }

  private _popupCardConfigCache = new Map<string, PopupCardConfigCache>();
  private _cardElementCache = new Map<string, CardElementCache>();
  private _sortEntitiesMemo = memoizeOne(
    (
      entities: HassEntity[],
      mode: string,
      locale: string,
      hass: HomeAssistant | undefined,
    ) => {
      const hassStates = hass?.states ?? {};
      const arr = entities.slice();
      if (mode === "state") {
        const cmp = compareByFriendlyName(hassStates, locale);
        return arr.sort((a, b) => {
          const aActive = this._isEntityActive(a) ? 0 : 1;
          const bActive = this._isEntityActive(b) ? 0 : 1;
          if (aActive !== bActive) return aActive - bActive;
          const aDom = computeDomain(a.entity_id);
          const bDom = computeDomain(b.entity_id);
          const aState = hass
            ? translateEntityState(hass, a.state, aDom)
            : a.state;
          const bState = hass
            ? translateEntityState(hass, b.state, bDom)
            : b.state;
          const s = (aState || "").localeCompare(bState || "");
          if (s !== 0) return s;
          return cmp(a.entity_id, b.entity_id);
        });
      }
      const cmp = compareByFriendlyName(hassStates, locale);
      return arr.sort((a, b) => cmp(a.entity_id, b.entity_id));
    }
  );
  private _configHash(obj: unknown): string {
    return JSON.stringify(obj);
  }

  private _getGroupCustomization() {
    if (this.selectedGroup !== undefined && this.card._config.content?.[this.selectedGroup]) {
      const groupId = this.card._config.content[this.selectedGroup];
      return this.card.getCustomizationForType(groupId);
    }
    return undefined;
  }

  private _areaMapMemo = memoizeOne(
    (areas: HomeAssistant["areas"]) => {
      const map = new Map<string, string>();
      const arr = Array.isArray(areas) ? areas : Object.values(areas ?? {});
      for (const a of arr) {
        if (a && a.area_id && a.name) map.set(a.area_id, a.name);
      }
      return map;
    }
  );

  private sortEntitiesForPopup = (entities: HassEntity[]): HassEntity[] => {
    const customization = this._getGroupCustomization();
    const mode = customization?.popup_sort || this.card._config?.popup_sort || "name";
    return this._sortEntitiesMemo(
      entities,
      mode,
      this.hass?.locale?.language ?? "en",
      this.hass,
    );
  };

  private groupAndSortEntities = memoizeOne(
    (
      entities: HassEntity[],
      areaMap: Map<string, string>,
      sortEntities: (ents: HassEntity[]) => HassEntity[]
    ): Array<[string, HassEntity[]]> => {
      const groups = new Map<string, HassEntity[]>();
      for (const entity of entities) {
        const areaId = this.getAreaForEntity(entity);
        if (!groups.has(areaId)) {
          groups.set(areaId, []);
        }
        groups.get(areaId)!.push(entity);
      }

      const sortedGroups = Array.from(groups.entries()).sort(
        ([areaIdA], [areaIdB]) => {
          const nameA =
            areaMap.get(areaIdA)?.toLowerCase() ??
            (areaIdA === "unassigned" ? "unassigned" : areaIdA);
          const nameB =
            areaMap.get(areaIdB)?.toLowerCase() ??
            (areaIdB === "unassigned" ? "unassigned" : areaIdB);
          return nameA.localeCompare(nameB);
        }
      );

      return sortedGroups.map(([areaId, ents]) => [areaId, sortEntities(ents)]);
    }
  );

  private _renderAreaHeader(
    areaId: string,
    areaMap: Map<string, string>,
    suffix = "",
  ) {
    const areaName =
      areaMap.get(areaId) ??
      (areaId === "unassigned"
        ? getTranslation("unassigned", this.hass!.locale.language)
        : areaId);
    return html`
      <div class="area-header">
        <h4>${areaName}${suffix}</h4>
        ${this._isToggleableDomain
          ? html`<ha-icon-button
              class="area-toggle-btn"
              .path=${mdiToggleSwitchOutline}
              @click=${(e: Event) => {
                e.stopPropagation();
                this.toggleArea(areaId);
              }}
              label="${this._getDomainAreaToggleLabel(areaName)}"
            ></ha-icon-button>`
          : ""}
      </div>
    `;
  }

  protected render() {
    if (!this.hass) return html``;

    const customization = this._getGroupCustomization();
    const isListMode = customization?.list_mode ?? this.card.list_mode;
    const columnsConfig = customization?.columns ?? this.card._config.columns ?? 4;
    const columns = isListMode ? 1 : columnsConfig;
    
    const domain = this.selectedDomain!;
    const deviceClass = this.selectedDeviceClass;
    const group = this.selectedGroup;
    const card = this.card;
    const areaMap = this._areaMapMemo(this.hass?.areas);

    let ents: HassEntity[] = this._entities;
    let isNoGroup = false;

    if (group === undefined && domain) {
      isNoGroup = true;
    }

    const flatSorted = this.sortEntitiesForPopup(ents);
    const currentIdsSet = new Set(ents.map((e) => e.entity_id));
    Array.from(this._cardEls.keys()).forEach((key) => {
      if (!currentIdsSet.has(key)) this._cardEls.delete(key);
    });
    this._lastEntityIds = ents.map((e) => e.entity_id);

    const sortedGroups = this.groupAndSortEntities(
      ents,
      areaMap,
      this.sortEntitiesForPopup
    );

    const ungroupAreas =
      customization?.ungroup_areas === true ||
      card?._config?.ungroupAreas === true ||
      card?._config?.ungroup_areas === true ||
      (card?._config?.area_grouping !== undefined &&
        card?._config?.area_grouping === false);

    const maxCardsPerArea = sortedGroups.length
      ? Math.max(...sortedGroups.map(([, ents]) => ents.length))
      : 0;
    const displayColumns = !ungroupAreas
      ? Math.min(columns, Math.max(1, maxCardsPerArea))
      : Math.min(columns, Math.max(1, ents.length));
    this.style.setProperty("--columns", String(displayColumns));

    const key = typeKey(domain, deviceClass);
    const domainCustomization =
      typeof card?.getCustomizationForType === "function"
        ? card.getCustomizationForType(key)
        : undefined;
    const isInverted = domainCustomization?.invert === true;

    return html`
      <ha-adaptive-dialog
        .hass=${this.hass}
        .open=${this.open}
        @closed=${this._onDialogClosed}
        flexcontent
      >
        <ha-icon-button
          slot="headerNavigationIcon"
          .path=${mdiClose}
          @click=${this._close}
          .label=${this.hass!.localize("ui.common.close")}
        ></ha-icon-button>
        <span slot="headerTitle">
          ${(() => {
            const group = this.selectedGroup;
            const card = this.card;
            if (group !== undefined && card._config?.content?.[group]) {
              return entitiesIn(this.hass!, card._config.content[group]);
            }
            return this.selectedDomain && this.selectedDeviceClass
              ? this.computeLabel(
                  { name: "header" },
                  this.selectedDomain,
                  this.selectedDeviceClass
                )
              : this.computeLabel(
                  { name: "header" },
                  this.selectedDomain || undefined
                );
          })()}
        </span>

        ${isNoGroup
          ? html`
              <ha-dropdown
                slot="headerActionItems"
                placement="bottom-end"
                @wa-select=${this._handleMenuAction}
                @closed=${(e: Event) => e.stopPropagation()}
              >
                <ha-icon-button
                  slot="trigger"
                  .label=${this.hass!.localize("ui.common.menu")}
                  .path=${mdiDotsVertical}
                ></ha-icon-button>

                ${this._isToggleableDomain
                  ? html`<ha-dropdown-item
                      graphic="icon"
                      .action=${"toggle_domain"}
                    >
                      <ha-svg-icon
                        slot="icon"
                        .path=${mdiToggleSwitchOutline}
                      ></ha-svg-icon>
                      ${this._getDomainToggleLabel(isInverted)}
                    </ha-dropdown-item>`
                  : ""}

                <ha-dropdown-item
                  graphic="icon"
                  .action=${"toggle_all"}
                >
                  <ha-svg-icon
                    slot="icon"
                    .path=${mdiSwapHorizontal}
                  ></ha-svg-icon>
                  ${this.hass!.localize("ui.card.common.toggle") +
                  " " +
                  this.hass!.localize(
                    "component.sensor.entity_component._.state_attributes.state_class.state.total"
                  ) +
                  " " +
                  this.hass!.localize(
                    "ui.panel.lovelace.editor.card.entities.name"
                  )}
                </ha-dropdown-item>
              </ha-dropdown>
            `
          : ""}
        <div class="dialog-content scrollable ha-scrollbar" @hass-more-info=${this._handleMoreInfo}>
          ${isListMode
            ? !ungroupAreas
              ? html`
                  <ul class="entity-list">
                    ${repeat(
                      sortedGroups,
                      ([areaId]) => areaId,
                      ([areaId, groupEntities]) => {
                        return html`
                          <li class="entity-item">
                            ${this._renderAreaHeader(areaId, areaMap, ":")}
                            <ul>
                              ${repeat(
                                groupEntities,
                                (entity) => entity.entity_id,
                                (entity) =>
                                  html`<li class="entity-item">
                                    - ${entity.entity_id}
                                  </li>`
                              )}
                            </ul>
                          </li>
                        `;
                      }
                    )}
                  </ul>
                `
              : html`
                  <ul class="entity-list">
                    ${repeat(
                      flatSorted,
                      (entity) => entity.entity_id,
                      (entity) =>
                        html`<li class="entity-item">- ${entity.entity_id}</li>`
                    )}
                  </ul>
                `
            : !ungroupAreas
            ? html`${sortedGroups.map(([areaId, groupEntities]) => {
                return html`
                  <div class="cards-wrapper">
                    ${this._renderAreaHeader(areaId, areaMap)}
                    <div class="entity-cards">
                      ${repeat(
                        groupEntities,
                        (entity) => entity.entity_id,
                        (entity) => html`
                          <div class="entity-card">
                            ${this._getOrCreateCard(entity)}
                          </div>
                        `
                      )}
                    </div>
                  </div>
                `;
              })}`
            : html`
                <h4></h4>
                <div class="entity-cards">
                  ${repeat(
                    flatSorted,
                    (entity) => entity.entity_id,
                    (entity) => html`
                      <div class="entity-card">
                        ${this._getOrCreateCard(entity)}
                      </div>
                    `
                  )}
                </div>
              `}
          ${ents.length === 0 ? this.content : ""}
        </div>
      </ha-adaptive-dialog>
    `;
  }

  static styles = css`
    :host {
      display: block;
      --responsive-columns: var(--columns, 4);
    }
    :host([hidden]) {
      display: none;
    }

    ha-adaptive-dialog {
      --dialog-content-padding: 12px;
      --ha-dialog-max-width: 96vw !important;
      --ha-dialog-width-md: calc((var(--responsive-columns) * 22.5vw) + 3vw) !important;
      --ha-bottom-sheet-height: calc(100dvh - max(var(--safe-area-inset-top), 48px)) !important;
      --ha-bottom-sheet-max-height: var(--ha-bottom-sheet-height) !important;
    }

    /* Padding (not margin) inside the scroll area leaves room for card
       shadows from themes; the scroll box clips at its own edge. */
    .dialog-content.scrollable {
      padding: 4px 8px 24px;
      box-sizing: border-box;
      max-height: 80vh;
      overflow-y: auto;
      scrollbar-width: none;
      -ms-overflow-style: none;
    }
    .dialog-content.scrollable::-webkit-scrollbar {
      display: none;
    }
    .cards-wrapper {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      box-sizing: border-box;
      width: 100%;
    }
    .entity-list {
      list-style: none;
      padding: 0 8px;
      margin: 0;
    }
    .entity-list .entity-item {
      list-style: none;
      margin: 0.2em 0;
    }
    h4 {
      width: 100%;
      padding-left: 1.5em;
      box-sizing: border-box;
      font-size: 1.2em;
      margin: 0.6em 0;
    }
    .area-header {
      display: flex;
      align-items: center;
      gap: 0.3em;
      width: 100%;
      box-sizing: border-box;
    }
    .area-header h4 {
      margin: 0.6em 0;
      width: auto;
      padding-left: 1rem;
    }
    .area-toggle-btn {
      --mdc-icon-button-icon-size: 20px;
      color: var(--secondary-text-color, rgba(0, 0, 0, 0.54));
    }
    .area-toggle-btn:hover {
      color: var(--primary-color, #03a9f4);
    }
    .entity-cards {
      display: grid;
      grid-template-columns: repeat(var(--responsive-columns), 1fr);
      gap: 8px;
      width: 100%;
      box-sizing: border-box;
      justify-content: center;
      padding: 8px;
    }
    .entity-card {
      width: 100%;
      min-width: 0;
      box-sizing: border-box;
    }
    @media (max-width: 1200px) {
      :host {
        --responsive-columns: min(var(--columns, 4), 3);
      }
      ha-adaptive-dialog {
        --ha-dialog-width-md: calc((var(--responsive-columns) * 44.5vw) + 3vw) !important;
      }
      h4 {
        width: 100%;
        font-size: 1.2em;
        margin: 0.6em 0;
        padding: 0 1em;
        box-sizing: border-box;
      }
    }

    @media (max-width: 900px) {
      :host {
        --responsive-columns: min(var(--columns, 4), 2);
      }
      ha-adaptive-dialog {
        --ha-dialog-width-md: calc((var(--responsive-columns) * 29.5vw) + 3vw) !important;
      }
      h4 {
        width: 100%;
        font-size: 1.2em;
        margin: 0.6em 0;
        padding: 0 1em;
        box-sizing: border-box;
      }
    }

    @media (max-width: 600px) {
      :host {
        --responsive-columns: 1;
      }
      ha-adaptive-dialog {
        --dialog-content-padding: 8px;
        --ha-dialog-width-md: 100vw !important;
      }
      .cards-wrapper {
        align-items: stretch;
        width: 100%;
      }
      .entity-cards {
        grid-template-columns: 1fr;
        width: 100%;
      }
      h4 {
        width: 100%;
        font-size: 1.2em;
        margin: 0.6em 0;
        padding: 0 0.3em;
        box-sizing: border-box;
      }
    }
  `;
}


customElements.define("status-card-popup", StatusCardPopup);

class StatusCardPopupConfirmation extends StatusCardDialogBase {
  @property({ attribute: false }) public hass?: HomeAssistant;
  @property({ attribute: false }) public card?: StatusCard;
  @property({ type: String }) public selectedDomain?: string;
  @property({ type: String }) public selectedDeviceClass?: string;

  public showDialog(params: {
    hass: HomeAssistant;
    card: StatusCard;
    selectedDomain?: string;
    selectedDeviceClass?: string;
  }): void {
    this.hass = params.hass;
    this.card = params.card;
    this.selectedDomain = params.selectedDomain;
    this.selectedDeviceClass = params.selectedDeviceClass;
    // Reopened while closing: false would make HA track this dialog twice.
    this._resolveClose();
    this.open = true;
    this.requestUpdate();
  }

  private _confirm = () => {
    try {
      this.card?.toggleDomain?.(this.selectedDomain, this.selectedDeviceClass);
    } catch (e) {
      console.debug("status-card: Failed to toggle domain", e);
    }
    this._close();
  };

  protected render() {
    if (!this.hass || !this.card) return html``;

    const domain = this.selectedDomain || "";
    const deviceClass = this.selectedDeviceClass;
    const key = typeKey(domain, deviceClass);
    const customization = this.card?.getCustomizationForType?.(key);
    const isInverted = customization?.invert === true;

    return html`
      <ha-adaptive-dialog
        .hass=${this.hass}
        .open=${this.open}
        @closed=${this._onDialogClosed}
      >
        <ha-icon-button
          slot="headerNavigationIcon"
          .path=${mdiClose}
          @click=${this._close}
          .label=${this.hass.localize("ui.common.close")}
        ></ha-icon-button>
        <span slot="headerTitle">
          ${isInverted
            ? this.hass.localize("ui.card.common.turn_on") + "?"
            : this.hass.localize("ui.card.common.turn_off") + "?"}
        </span>
        <div class="dialog-content">
          ${this.hass.localize(
            "ui.panel.lovelace.cards.actions.action_confirmation",
            {
              action: isInverted
                ? this.hass.localize("ui.card.common.turn_on")
                : this.hass.localize("ui.card.common.turn_off"),
            }
          )}
        </div>
        <div slot="footer" style="display:flex;justify-content:flex-end;gap:8px;padding:8px 16px 16px;">
          <ha-button
            appearance="plain"
            @click=${this._close}
          >
            ${this.hass.localize("ui.common.no")}
          </ha-button>
          <ha-button
            appearance="accent"
            @click=${this._confirm}
          >
            ${this.hass.localize("ui.common.yes")}
          </ha-button>
        </div>
      </ha-adaptive-dialog>
    `;
  }

}

customElements.define(
  "status-card-popup-confirmation",
  StatusCardPopupConfirmation
);