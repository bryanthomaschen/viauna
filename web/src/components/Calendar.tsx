// The calendar: a day, week, month, schedule or four-day view of the mailbox's calendars
// (FullCalendar), the sidebar with a month to jump around in and the calendars to show
// or hide, the card an event opens, and events found by a search. The address holds the
// view and a date in it (/u/0/calendar/week/2026-10-21), so Back and a reload keep the
// place. Times are shown in the calendar's time zone, which FullCalendar is given.
import "@fullcalendar/react/skeleton.css";
import "@fullcalendar/react/themes/monarch/theme.css";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Popover from "@radix-ui/react-popover";
import FullCalendar, {
  type CalendarRef,
  type DateClickInfo,
  type DateSelectInfo,
  type DatesSetInfo,
  type EventClickInfo,
  type EventDropInfo,
  type EventInput as FcEvent,
  type EventResizeDoneInfo,
  type SlotHeaderInfo,
} from "@fullcalendar/react";
import dayGridPlugin from "@fullcalendar/react/daygrid";
import interactionPlugin from "@fullcalendar/react/interaction";
import listPlugin from "@fullcalendar/react/list";
import enAu from "@fullcalendar/react/locales/en-au";
import enGb from "@fullcalendar/react/locales/en-gb";
import enNz from "@fullcalendar/react/locales/en-nz";
import monarchPlugin from "@fullcalendar/react/themes/monarch";
import timeGridPlugin from "@fullcalendar/react/timegrid";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { Temporal } from "temporal-polyfill";
import {
  ArrowLeft, Bell, CalendarDays, ChevronDown, ChevronLeft, ChevronRight, Copy, Download, EllipsisVertical, Eye, Globe, Link, MapPin, Pencil, Plus, RefreshCw, Repeat,
  Settings, Text, Trash2, TriangleAlert, Upload, UserRound, Video, X,
} from "lucide-react";
import { type FormEvent, type ReactNode, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { ui, useAccount } from "../lib/account";
import { api } from "../lib/api";
import { useConfig } from "../lib/config";
import {
  VIEW_KEYS,
  VIEW_LABELS,
  addDays,
  addMinutes,
  askScope,
  askSend,
  calendarsQuery,
  firstDay,
  formatWhen,
  instantToWall,
  reminderText,
  repeatText,
  showCalendars,
  textOnColor,
  today,
  useCalendarZone,
  wallToMs,
  zoneOffset,
} from "../lib/calendar";
import { CALENDAR_VIEWS, type CalendarView, type Route, calendarPath, navigate } from "../lib/router";
import { prefs, toast } from "../lib/store";
import type { Answer, CalendarInfo, EventSummary, Scope } from "../lib/types";
import { IconButton, menuPlacement, narrow, useNarrow } from "./common";
import { deleteEvent, undoable } from "./EventDialog";
import { Guests } from "./Invitation";
import { useViewHandlers } from "./shortcuts";
import { SettingsNavItem } from "./Sidebar";

/** FullCalendar's name for each view; the four-day and schedule views are its custom ones. */
const FC_VIEW: Record<CalendarView, string> = {
  day: "timeGridDay",
  week: "timeGridWeek",
  month: "dayGridMonth",
  schedule: "listSchedule",
  "4days": "timeGridFourDays",
};
const VIEW_OF = Object.fromEntries(Object.entries(FC_VIEW).map(([k, v]) => [v, k])) as Record<string, CalendarView>;

// A phone's toolbar has room for the month ("Oct 2026"), or in the day view, the day.
const SHORT_TITLE = { month: "short", year: "numeric" } as const;
const SHORT_DAY_TITLE = { weekday: "short", day: "numeric", month: "short" } as const;

// Viauna's words are English, so the calendar's are too, in the browser's English if it has
// one (en-GB writes "21 October"); times follow the browser's 12- or 24-hour clock.
const LOCALES = [enGb, enAu, enNz];
const LOCALE = LOCALES.find((l) => l.code === navigator.language.toLowerCase())?.code ?? "en";
const HOUR12 = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12 ?? true;
const HOUR_FORMAT = new Intl.DateTimeFormat(undefined, HOUR12 ? { hour: "numeric", timeZone: "UTC", hour12: true } : { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" });

/** The view to show: the address's, else the last one picked, else week (schedule on a phone). */
function useView(route: Route): CalendarView {
  const picked = prefs.use((p) => p.calendarView);
  return route.calendar?.view ?? picked ?? (narrow() ? "schedule" : "week");
}

function useCalendars() {
  const acct = useAccount();
  return useQuery({ ...calendarsQuery(acct.index), staleTime: 60_000 });
}

const NONE: CalendarInfo[] = [];

const openEvent = (e: { id: number; occurrence: string | null }) => ui.set((s) => ({ ...s, eventDialog: { id: e.id, occurrence: e.occurrence } }));
const newEvent = (initial: NonNullable<ReturnType<typeof ui.get>["eventDialog"]>["initial"] = {}) => ui.set((s) => ({ ...s, eventDialog: { initial } }));

// ---------------------------------------------------------------- the sidebar

export function CalendarSidebar({ route, collapsed, open }: { route: Route; collapsed: boolean; open: boolean }) {
  const acct = useAccount();
  const client = useQueryClient();
  const zone = useCalendarZone();
  const view = useView(route);
  const calendars = useCalendars().data?.calendars ?? [];
  const selected = route.calendar?.date ?? today(zone);
  const toggle = (c: CalendarInfo, visible: boolean) => showCalendars(client, acct.index, { [c.id]: visible });
  const only = (c: CalendarInfo) =>
    showCalendars(client, acct.index, Object.fromEntries(calendars.filter((x) => x.visible !== (x.id === c.id)).map((x) => [x.id, x.id === c.id])));
  const feeds = useConfig().data?.calendarFeeds ?? false;
  const refetch = async (c: CalendarInfo) => {
    try {
      await api.refreshCalendar(acct.index, c.id);
      toast(`Fetched "${c.name}" again.`);
    } catch (err) {
      toast((err as Error).message, { error: true });
    }
    void client.invalidateQueries({ queryKey: ["calendars", acct.index] });
    void client.invalidateQueries({ queryKey: ["events", acct.index] });
  };
  const remove = (c: CalendarInfo) =>
    ui.set((s) => ({
      ...s,
      confirm: c.kind === "feed" ? {
        title: `Remove the calendar "${c.name}"?`,
        body: "Its events go from here. The calendar itself stays where it is on the web, and can be added again.",
        action: "Remove",
        run: async () => {
          await api.deleteCalendar(acct.index, c.id);
          void client.invalidateQueries({ queryKey: ["calendars", acct.index] });
          void client.invalidateQueries({ queryKey: ["events", acct.index] });
        },
      } : {
        title: `Delete the calendar "${c.name}"?`,
        body: "It and every event in it will be deleted. This can't be undone.",
        action: "Delete",
        run: async () => {
          await api.deleteCalendar(acct.index, c.id);
          void client.invalidateQueries({ queryKey: ["calendars", acct.index] });
          void client.invalidateQueries({ queryKey: ["events", acct.index] });
        },
      },
    }));

  /** A calendar in the list: its tick, its name, a warning if it couldn't be fetched, and its menu. */
  const item = (c: CalendarInfo) => (
    <li key={c.id} className="has-menu">
      <label className="nav-item" title={c.feed?.error ? `${c.name}: ${c.feed.error}` : c.name}>
        <input type="checkbox" className="calendar-check" checked={c.visible} style={{ accentColor: c.color }}
          onChange={(e) => toggle(c, e.target.checked)} />
        <span className="nav-label">{c.name}</span>
        {c.feed?.error && <TriangleAlert size={16} className="calendar-warning" aria-label="Couldn't be fetched" />}
      </label>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <button type="button" className="icon-btn xs nav-menu-btn" aria-label={`Options for ${c.name}`}>
            <EllipsisVertical size={16} />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content className="menu" align="start" {...menuPlacement(24)}>
            <DropdownMenu.Item className="menu-item" onSelect={() => only(c)}><Eye size={18} /> Show only this one</DropdownMenu.Item>
            <DropdownMenu.Item className="menu-item" onSelect={() => ui.set((s) => ({ ...s, calendarDialog: { calendar: c } }))}>
              <Settings size={18} /> {c.kind === "feed" ? "Settings" : "Name and colour"}
            </DropdownMenu.Item>
            {c.kind === "birthdays" && (
              <DropdownMenu.Item className="menu-item" onSelect={() => ui.set((s) => ({ ...s, contactDialog: { birthday: true } }))}>
                <Plus size={18} /> Add a birthday
              </DropdownMenu.Item>
            )}
            {c.kind === "feed" && (
              <DropdownMenu.Item className="menu-item" onSelect={() => void refetch(c)}><RefreshCw size={18} /> Refresh now</DropdownMenu.Item>
            )}
            <DropdownMenu.Item className="menu-item" onSelect={() => (location.href = api.exportCalendarUrl(acct.index, c.id, zone))}>
              <Download size={18} /> Export to a file (.ics)
            </DropdownMenu.Item>
            {!c.primary && c.kind !== "birthdays" && (
              <DropdownMenu.Item className="menu-item" onSelect={() => remove(c)}>
                <Trash2 size={18} /> {c.kind === "feed" ? "Remove calendar" : "Delete calendar"}
              </DropdownMenu.Item>
            )}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </li>
  );

  return (
    <nav className={`sidebar calendar-sidebar ${collapsed ? "collapsed" : ""} ${open ? "open" : ""}`} aria-label="Calendars">
      <button type="button" className="compose-btn" onClick={() => newEvent()} title="Create an event">
        <Plus size={22} />
        <span>Create</span>
      </button>
      {!collapsed && (
        <MiniMonth
          key={selected.slice(0, 7)}
          selected={selected}
          zone={zone}
          weekStart={firstDay(acct.settings?.weekStart)}
          onPick={(date) => {
            ui.set((s) => ({ ...s, sidebarOpen: false }));
            navigate(calendarPath(acct.index, view, date));
          }}
        />
      )}
      <div className="nav-section">
        <span>My calendars</span>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <IconButton label="Add a calendar" size="sm"><Plus size={18} /></IconButton>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className="menu" align="end" {...menuPlacement(32)}>
              <DropdownMenu.Item className="menu-item" onSelect={() => ui.set((s) => ({ ...s, calendarDialog: {} }))}><Plus size={18} /> New calendar</DropdownMenu.Item>
              <DropdownMenu.Item className="menu-item" onSelect={() => ui.set((s) => ({ ...s, importDialog: true }))}><Upload size={18} /> Import from a file (.ics)</DropdownMenu.Item>
              {feeds && (
                <DropdownMenu.Item className="menu-item" onSelect={() => ui.set((s) => ({ ...s, subscribeDialog: true }))}><Link size={18} /> From the web, by its address</DropdownMenu.Item>
              )}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
      <ul className="nav calendar-list">
        {calendars.filter((c) => c.kind !== "feed").map((c) => item(c))}
      </ul>
      {calendars.some((c) => c.kind === "feed") && (
        <>
          <div className="nav-section"><span>Other calendars</span></div>
          <ul className="nav calendar-list">
            {calendars.filter((c) => c.kind === "feed").map((c) => item(c))}
          </ul>
        </>
      )}
      <SettingsNavItem route={route} tab="calendar" />
    </nav>
  );
}

/** A month to jump to a day from, as in the corner of Google Calendar. */
function MiniMonth({ selected, zone, weekStart, onPick }: { selected: string; zone: string; weekStart: number; onPick: (date: string) => void }) {
  const [month, setMonth] = useState(() => Temporal.PlainDate.from(selected).with({ day: 1 }));
  const now = today(zone);
  // Six rows from the first day of the week on or before the 1st.
  const first = month.subtract({ days: (month.dayOfWeek % 7 - weekStart + 7) % 7 });
  const days = Array.from({ length: 42 }, (_, i) => first.add({ days: i }));
  const names = Array.from({ length: 7 }, (_, i) => days[i].toLocaleString(undefined, { weekday: "narrow" }));
  const title = month.toLocaleString(undefined, { month: "long", year: "numeric" });
  return (
    <div className="mini-month">
      <div className="mini-month-head">
        <span>{title}</span>
        <IconButton label="Previous month" size="xs" onClick={() => setMonth(month.subtract({ months: 1 }))}><ChevronLeft size={16} /></IconButton>
        <IconButton label="Next month" size="xs" onClick={() => setMonth(month.add({ months: 1 }))}><ChevronRight size={16} /></IconButton>
      </div>
      <div className="mini-month-grid" role="group" aria-label={title}>
        {names.map((n, i) => <span key={i} className="mini-dow" aria-hidden>{n}</span>)}
        {days.map((d) => {
          const iso = d.toString();
          return (
            <button key={iso} type="button" onClick={() => onPick(iso)}
              className={`mini-day ${d.month !== month.month ? "other" : ""} ${iso === now ? "today" : ""} ${iso === selected ? "selected" : ""}`}
              aria-label={d.toLocaleString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}
              aria-current={iso === now ? "date" : undefined}>
              {d.day}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- the main panel

export function CalendarMain({ route }: { route: Route }) {
  return route.calendar?.search !== null && route.calendar?.search !== undefined ? <CalendarSearch query={route.calendar.search} /> : <CalendarGrid route={route} />;
}

type Anchored = { rect: DOMRect };
type QuickState = Anchored & { allDay: boolean; start: string; end: string };
type CardState = Anchored & { event: EventSummary };

function CalendarGrid({ route }: { route: Route }) {
  const acct = useAccount();
  const client = useQueryClient();
  const zone = useCalendarZone();
  const view = useView(route);
  const date = route.calendar?.date ?? today(zone);
  const p = prefs.use();
  const ref = useRef<CalendarRef>(null);
  const [range, setRange] = useState<{ from: string; to: string; title: string } | null>(null);
  const [quick, setQuick] = useState<QuickState | null>(null);
  const [card, setCard] = useState<CardState | null>(null);
  const phone = useNarrow();
  const minutes = acct.settings?.eventMinutes ?? 60;
  /** Where the last click on the grid was, for the card its selection opens. */
  const clickedAt = useRef<DOMRect | null>(null);
  const calendars = useCalendars().data?.calendars ?? NONE;
  const events = useQuery({
    queryKey: ["events", acct.index, range?.from, range?.to, zone],
    queryFn: () => api.events(acct.index, range!.from, range!.to, zone),
    enabled: !!range,
    placeholderData: keepPreviousData,
  });
  const refresh = () => void client.invalidateQueries({ queryKey: ["events", acct.index] });
  const calApi = () => ref.current?.getApi();

  // FullCalendar follows the address: Back, the mini month and the shortcuts all change it.
  useEffect(() => {
    const c = calApi();
    if (!c) return;
    if (c.view.type !== FC_VIEW[view] || c.formatIso(c.getDate(), true).slice(0, 10) !== date) c.changeView(FC_VIEW[view], date);
  }, [view, date]);

  const go = (v: CalendarView, d: string) => {
    if (v !== view) prefs.set((x) => ({ ...x, calendarView: v }));
    navigate(calendarPath(acct.index, v, d));
  };
  const step = (dir: 1 | -1) => {
    const c = calApi();
    if (!c) return;
    if (dir > 0) c.next();
    else c.prev();
    navigate(calendarPath(acct.index, view, c.formatIso(c.getDate(), true).slice(0, 10)));
  };

  useViewHandlers({
    next: () => step(1),
    prev: () => step(-1),
    nextMessage: () => step(1),
    prevMessage: () => step(-1),
    calendarView: (v) => go(v, date),
    today: () => go(view, today(zone)),
    create: () => newEvent(),
    escape: () => {
      setQuick(null);
      setCard(null);
    },
    commands: () => ({
      target: "Calendar",
      items: [
        { label: "Today", icon: CalendarDays, key: "t", run: () => go(view, today(zone)) },
        ...CALENDAR_VIEWS.filter((v) => v !== view).map((v) => ({ label: `${VIEW_LABELS[v]} view`, icon: CalendarDays, key: VIEW_KEYS[v], run: () => go(v, date) })),
        { label: "Next", icon: ChevronRight, key: "j", run: () => step(1) },
        { label: "Previous", icon: ChevronLeft, key: "k", run: () => step(-1) },
      ],
    }),
  });

  // A second zone's times beside the hours, as Google Calendar shows them: at the
  // offsets of the first day in view.
  const second = acct.settings?.secondTimeZone && acct.settings.secondTimeZone !== zone ? acct.settings.secondTimeZone : null;
  const secondHour = (arg: SlotHeaderInfo) => {
    if (!second || !arg.time) return arg.text;
    const minutes = Math.round((arg.time.milliseconds + arg.time.days * 86_400_000) / 60_000);
    const wall = `${range?.from ?? date}T${String(Math.floor(minutes / 60) % 24).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
    const other = instantToWall(wallToMs(wall, zone), second);
    return (
      <span className="slot-two">
        <span className="slot-second">{HOUR_FORMAT.format(new Date(`${other}:00Z`))}</span>
        <span>{arg.text}</span>
      </span>
    );
  };

  // Behind the list by a moment: a tick shows as it's clicked, and the grid redraws after.
  const shown = useDeferredValue(calendars);
  const visible = useMemo(() => new Map(shown.filter((c) => c.visible).map((c) => [c.id, c])), [shown]);
  const fcEvents = useMemo<FcEvent[]>(
    () =>
      (events.data?.events ?? [])
        .filter((e) => visible.has(e.calendarId))
        .map((e) => {
          const color = e.color ?? visible.get(e.calendarId)!.color;
          return {
            id: `${e.calendarId}:${e.id}:${e.occurrence ?? ""}`, title: e.title || "(No title)", start: e.start, end: e.end, allDay: e.allDay,
            color, contrastColor: textOnColor(color), extendedProps: { summary: e },
            // Free, and an invitation's answer: not answered yet, maybe, no.
            className: [e.busy ? "" : "event-free", e.response === "needs-action" ? "event-unanswered" : e.response === "tentative" ? "event-maybe" : e.response === "declined" ? "event-declined" : ""].join(" ").trim(),
            editable: !e.readOnly,
          };
        }),
    [events.data, visible],
  );

  const onDatesSet = (info: DatesSetInfo) => {
    setRange({ from: info.startStr.slice(0, 10), to: info.endStr.slice(0, 10), title: info.view.title });
  };

  // A drag selects the time it covers; a click selects an event of the usual length, as
  // in Google Calendar (selections need a few pixels of movement, so a click comes here).
  const onDateClick = (info: DateClickInfo) => {
    clickedAt.current = new DOMRect(info.jsEvent.clientX, info.jsEvent.clientY, 0, 0);
    if (info.allDay) calApi()?.select({ start: info.dateStr.slice(0, 10), allDay: true });
    else calApi()?.select({ start: info.date, end: new Date(info.date.getTime() + minutes * 60_000), allDay: false });
  };

  const onSelect = (info: DateSelectInfo) => {
    const start = info.allDay ? info.startStr.slice(0, 10) : instantToWall(info.start.getTime(), zone);
    const end = info.allDay ? info.endStr.slice(0, 10) : instantToWall(info.end.getTime(), zone);
    const at = info.jsEvent ? new DOMRect(info.jsEvent.clientX, info.jsEvent.clientY, 0, 0) : (clickedAt.current ?? new DOMRect(innerWidth / 2, innerHeight / 3, 0, 0));
    clickedAt.current = null;
    setCard(null);
    // A phone has no room for a card beside the time; the editor opens as the Create button's does.
    if (narrow()) {
      calApi()?.unselect();
      newEvent({ allDay: info.allDay, start, end });
      return;
    }
    setQuick({ rect: at, allDay: info.allDay, start, end });
  };

  const onEventClick = (info: EventClickInfo) => {
    info.jsEvent.preventDefault();
    setQuick(null);
    setCard({ rect: info.el.getBoundingClientRect(), event: info.event.extendedProps.summary as EventSummary });
  };

  const onMoved = async (info: EventDropInfo | EventResizeDoneInfo) => {
    const ev = info.event;
    const summary = ev.extendedProps.summary as EventSummary;
    // A repeating event: which occurrences move, or none if that's cancelled.
    let scope: Scope | undefined;
    if (summary.recurring) {
      const asked = await askScope("change");
      if (!asked) return info.revert();
      scope = asked;
    }
    // An event you organise with guests: tell them about the move, or not.
    const notify = summary.hostedWithGuests ? await askSend("change") : false;
    if (notify === null) return info.revert();
    const allDay = ev.allDay;
    let start: string;
    let end: string;
    if (allDay) {
      start = ev.startStr.slice(0, 10);
      end = ev.endStr ? ev.endStr.slice(0, 10) : addDays(start, 1);
    } else {
      start = instantToWall(ev.start!.getTime(), zone);
      end = ev.end ? instantToWall(ev.end.getTime(), zone) : addMinutes(start, minutes, zone);
    }
    api
      .updateEvent(acct.index, summary.id, { allDay, start, end, zone: allDay ? null : zone, occurrence: summary.occurrence, scope, notify }, zone)
      .then(({ undo, emailed }) => {
        refresh();
        toast(emailed ? "Event moved. The guests have been told." : "Event moved.", { action: undoable(acct.index, refresh)(undo) });
      })
      .catch((err: Error) => {
        info.revert();
        toast(err.message, { error: true });
      });
  };

  const close = () => {
    setQuick(null);
    calApi()?.unselect();
  };

  // FullCalendar redraws everything on each render it's given, which a tick, a card opening
  // or a refetch would otherwise cost, so it gets one only when what it shows changes. Its
  // handlers reach the latest state through `on`.
  const handlers = { onDatesSet, onSelect, onDateClick, onEventClick, onMoved, secondHour, navDay: (d: Date) => go("day", calApi()?.formatIso(d, true).slice(0, 10) ?? date) };
  const on = useRef(handlers);
  on.current = handlers;
  // An hour before now when the calendar opens, not each time the hour turns.
  const scrollTime = useMemo(() => `${String(Math.max(0, Temporal.Now.zonedDateTimeISO(zone).hour - 1)).padStart(2, "0")}:00:00`, [zone]);
  const weekStart = firstDay(acct.settings?.weekStart);
  const secondFrom = second ? (range?.from ?? date) : null;
  const grid = useMemo(
    () => (
      <FullCalendar
        ref={ref}
        plugins={[dayGridPlugin, timeGridPlugin, listPlugin, interactionPlugin, monarchPlugin]}
        initialView={FC_VIEW[view]}
        initialDate={date}
        views={{
          timeGridFourDays: { type: "timeGrid", duration: { days: 4 } },
          listSchedule: { type: "list", duration: { days: 30 }, noEventsText: "Nothing in the next 30 days" },
          ...(phone ? { timeGridDay: { titleFormat: SHORT_DAY_TITLE } } : {}),
        }}
        {...(phone ? { titleFormat: SHORT_TITLE } : {})}
        headerToolbar={false}
        timeZone={zone}
        firstDay={weekStart}
        weekends={p.calendarWeekends}
        weekNumbers={p.calendarWeekNumbers}
        nowIndicator
        height="100%"
        expandRows
        scrollTime={scrollTime}
        // Rows of a quarter hour, labelled by the hour. A drag snaps to a row; with rows
        // longer than the snap, FullCalendar tracks an event by its middle, which then
        // sits on a snap boundary and makes the event jump 15 minutes as it's picked up.
        slotDuration="00:15:00"
        slotHeaderInterval="01:00:00"
        slotHeaderInnerClass="calendar-slot-label"
        listItemEventTitleClass="calendar-list-title"
        listDaysClass="calendar-list-days"
        {...(second
          ? {
              slotHeaderContent: (arg: SlotHeaderInfo) => on.current.secondHour(arg),
              allDayHeaderContent: () => (
                <span className="slot-two zone-labels" title={`${second.replace(/_/g, " ")} and ${zone.replace(/_/g, " ")}`}>
                  <span className="slot-second">{zoneOffset(second)}</span>
                  <span>{zoneOffset(zone)}</span>
                </span>
              ),
            }
          : {})}
        locales={LOCALES}
        locale={LOCALE}
        eventTimeFormat={{ hour: "numeric", minute: "2-digit", hour12: HOUR12 }}
        slotHeaderFormat={HOUR12 ? { hour: "numeric", omitZeroMinute: true, meridiem: "short" } : { hour: "2-digit", minute: "2-digit", hour12: false }}
        fixedWeekCount={false}
        dayMaxEvents
        selectable
        selectMirror
        selectMinDistance={5}
        editable
        navLinks
        navLinkDayClick={(d: Date) => on.current.navDay(d)}
        events={fcEvents}
        datesSet={(info) => on.current.onDatesSet(info)}
        select={(info) => on.current.onSelect(info)}
        dateClick={(info) => on.current.onDateClick(info)}
        eventClick={(info) => on.current.onEventClick(info)}
        eventDrop={(info) => void on.current.onMoved(info)}
        eventResize={(info) => void on.current.onMoved(info)}
      />
    ),
    [zone, weekStart, p.calendarWeekends, p.calendarWeekNumbers, second, secondFrom, scrollTime, fcEvents, phone],
  );

  return (
    <>
      <div className="toolbar calendar-toolbar">
        <button type="button" className="btn btn-outline" onClick={() => go(view, today(zone))}>Today</button>
        <IconButton label={`Previous ${view === "month" ? "month" : view === "day" ? "day" : "period"}`} onClick={() => step(-1)}><ChevronLeft size={20} /></IconButton>
        <IconButton label={`Next ${view === "month" ? "month" : view === "day" ? "day" : "period"}`} onClick={() => step(1)}><ChevronRight size={20} /></IconButton>
        <h2 className="calendar-title" aria-live="polite">
          {/* A phone's schedule names the month it starts in; its days say the rest. */}
          {phone && view === "schedule" && range ? Temporal.PlainDate.from(range.from).toLocaleString(LOCALE, SHORT_TITLE) : range?.title ?? ""}
        </h2>
        <div className="grow" />
        {events.isFetching && <div className="spinner" aria-label="Loading events" />}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button type="button" className="btn btn-outline view-btn" aria-label={`View: ${VIEW_LABELS[view]}`}>
              {VIEW_LABELS[view]} <ChevronDown size={16} />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className="menu" align="end" {...menuPlacement(36)}>
              {CALENDAR_VIEWS.map((v) => (
                <DropdownMenu.Item key={v} className="menu-item" onSelect={() => go(v, date)}>
                  <span style={{ flex: 1 }}>{VIEW_LABELS[v]}</span>
                  {p.shortcuts && <kbd>{VIEW_KEYS[v]}</kbd>}
                </DropdownMenu.Item>
              ))}
              <DropdownMenu.Separator className="menu-sep" />
              <DropdownMenu.CheckboxItem className="menu-item" checked={p.calendarWeekends}
                onCheckedChange={(on) => prefs.set((x) => ({ ...x, calendarWeekends: !!on }))}>
                <span style={{ flex: 1 }}>Show weekends</span>
                {p.calendarWeekends && <span aria-hidden>✓</span>}
              </DropdownMenu.CheckboxItem>
              <DropdownMenu.CheckboxItem className="menu-item" checked={p.calendarWeekNumbers}
                onCheckedChange={(on) => prefs.set((x) => ({ ...x, calendarWeekNumbers: !!on }))}>
                <span style={{ flex: 1 }}>Show week numbers</span>
                {p.calendarWeekNumbers && <span aria-hidden>✓</span>}
              </DropdownMenu.CheckboxItem>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
      <div className="calendar-grid">{grid}</div>
      {quick && <QuickCreate state={quick} calendars={calendars} onClose={close} onSaved={refresh} />}
      {card && (card.event.contactId !== null
        ? <ContactDateCard state={card} calendars={calendars} onClose={() => setCard(null)} />
        : <EventCard state={card} calendars={calendars} onClose={() => setCard(null)} onChanged={refresh} />)}
    </>
  );
}

/**
 * An anchor at a point or an element's box, for a card that opens where the click was; on a
 * phone, where the card is as wide as the screen, at the foot of the screen (see cardSide).
 */
function At({ rect }: { rect: DOMRect }) {
  const at = () => (narrow() ? new DOMRect(innerWidth / 2, innerHeight - 8, 0, 0) : rect);
  const virtual = useRef({ getBoundingClientRect: at });
  virtual.current.getBoundingClientRect = at;
  return <Popover.Anchor virtualRef={virtual} />;
}

/** Which side of its anchor a card opens on: beside it, or on a phone, above the foot of the screen. */
const cardSide = () => (narrow() ? { side: "top", align: "center" } as const : { side: "right", align: "start" } as const);

/** Click or drag on the grid: a title, and Save; "More options" opens the full editor. */
function QuickCreate({ state, calendars, onClose, onSaved }: { state: QuickState; calendars: CalendarInfo[]; onClose: () => void; onSaved: () => void }) {
  const acct = useAccount();
  const zone = useCalendarZone();
  const [title, setTitle] = useState("");
  const [calendarId, setCalendarId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const writable = calendars.filter((c) => !c.readOnly);
  const chosen = calendarId ?? writable.find((c) => c.primary)?.id ?? writable[0]?.id ?? null;
  const times = { allDay: state.allDay, start: state.start, end: state.end };
  const more = () => {
    onClose();
    newEvent({ ...times, title, calendarId: chosen ?? undefined });
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (chosen === null) return;
    setBusy(true);
    try {
      await api.createEvent(
        acct.index, chosen,
        { ...times, title, zone: state.allDay ? null : zone, endZone: null, location: "", description: "", busy: true, color: null, video: null, repeat: null },
        zone,
      );
      onSaved();
      onClose();
    } catch (err) {
      toast((err as Error).message, { error: true });
      setBusy(false);
    }
  };
  return (
    <Popover.Root open onOpenChange={(o) => !o && onClose()}>
      <At rect={state.rect} />
      <Popover.Portal>
        <Popover.Content className="popover event-card" {...cardSide()} sideOffset={8} collisionPadding={16} aria-label="New event">
          <div className="event-card-tools">
            <IconButton label="Close" size="sm" onClick={onClose}><X size={18} /></IconButton>
          </div>
          <form className="quick-create" onSubmit={(e) => void save(e)}>
            <input className="quick-title" aria-label="Title" placeholder="Add title" value={title} autoFocus maxLength={500} onChange={(e) => setTitle(e.target.value)} />
            <div className="event-card-row"><CalendarDays size={18} aria-hidden /> {formatWhen(times)}</div>
            {writable.length > 1 && (
              <label className="event-card-row">
                <span className="swatch" style={{ background: writable.find((c) => c.id === chosen)?.color }} aria-hidden />
                <select aria-label="Calendar" value={chosen ?? ""} onChange={(e) => setCalendarId(Number(e.target.value))}>
                  {writable.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </label>
            )}
            <div className="buttons">
              <button type="button" className="btn btn-text" onClick={more}>More options</button>
              <button type="submit" className="btn btn-primary" disabled={busy || chosen === null}>Save</button>
            </div>
          </form>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Web addresses in a description, as links; the rest as text. */
function linked(text: string): ReactNode[] {
  return text.split(/(https?:\/\/[^\s<>"]+)/g).map((part, i) =>
    i % 2 ? <a key={i} href={part} target="_blank" rel="noopener noreferrer">{part}</a> : part,
  );
}

/** A date on the Birthdays calendar: whose, when, and their contact to change it in. */
function ContactDateCard({ state, calendars, onClose }: { state: CardState; calendars: CalendarInfo[]; onClose: () => void }) {
  const e = state.event;
  const calendar = calendars.find((c) => c.id === e.calendarId);
  const openContact = () => {
    onClose();
    ui.set((s) => ({ ...s, contactDialog: { id: e.contactId! } }));
  };
  return (
    <Popover.Root open onOpenChange={(o) => !o && onClose()}>
      <At rect={state.rect} />
      <Popover.Portal>
        <Popover.Content className="popover event-card" {...cardSide()} sideOffset={8} collisionPadding={16} aria-label={e.title}
          tabIndex={-1} onOpenAutoFocus={(ev) => { ev.preventDefault(); (ev.currentTarget as HTMLElement).focus(); }}>
          <div className="event-card-tools">
            <IconButton label="Close" size="sm" onClick={onClose}><X size={18} /></IconButton>
          </div>
          <div className="event-card-title">
            <span className="swatch lg" style={{ background: calendar?.color }} aria-hidden />
            <h3>{e.title}</h3>
          </div>
          <div className="event-card-row muted">{formatWhen({ allDay: true, start: e.start, end: e.end })}</div>
          {calendar && <div className="event-card-row muted"><CalendarDays size={18} aria-hidden /> {calendar.name}, from your contacts</div>}
          <button type="button" className="btn btn-outline event-join" onClick={openContact}><UserRound size={18} /> Open contact</button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** "Going? Yes Maybe No" on an invitation kept in the calendar; a change tells the organiser. */
function EventAnswer({ id, answer, onChanged }: { id: number; answer: Answer; onChanged: () => void }) {
  const acct = useAccount();
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const choose = async (value: "accepted" | "tentative" | "declined", label: string) => {
    setBusy(true);
    try {
      const r = await api.respondToEvent(acct.index, id, value);
      void client.invalidateQueries({ queryKey: ["event", acct.index, id] });
      void client.invalidateQueries({ queryKey: ["invitation", acct.index] });
      onChanged();
      toast(`Answered "${label.toLowerCase()}".${r.sent ? " The organiser has been told." : ""}`);
    } catch (err) {
      toast((err as Error).message, { error: true });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="event-card-row invite-actions">
      <span className="invite-going">Going?</span>
      <div className="invite-answers" role="group" aria-label="Going?">
        {([["accepted", "Yes"], ["tentative", "Maybe"], ["declined", "No"]] as const).map(([value, label]) => (
          <button key={value} type="button" className={`btn ${answer === value ? "btn-primary" : "btn-outline"}`} aria-pressed={answer === value}
            disabled={busy} onClick={() => void choose(value, label)}>{label}</button>
        ))}
      </div>
    </div>
  );
}

/** What clicking an event opens: when and where, the video call, and Edit and Delete. */
function EventCard({ state, calendars, onClose, onChanged }: { state: CardState; calendars: CalendarInfo[]; onClose: () => void; onChanged: () => void }) {
  const acct = useAccount();
  const zone = useCalendarZone();
  const e = state.event;
  const detail = useQuery({
    queryKey: ["event", acct.index, e.id, zone, e.occurrence],
    queryFn: () => api.event(acct.index, e.id, zone, e.occurrence),
    staleTime: 0,
  });
  const d = detail.data?.event;
  const calendar = calendars.find((c) => c.id === e.calendarId);
  const when = e.allDay ? { allDay: true, start: e.start, end: e.end } : { allDay: false, start: instantToWall(e.start, zone), end: instantToWall(e.end, zone) };
  const edit = () => {
    onClose();
    openEvent(e);
  };
  const duplicate = () => {
    if (!d) return;
    onClose();
    const { id: _id, created: _c, updated: _u, eventZone: _z, eventEndZone: _ez, occurrence: _o, recurring: _r, readOnly: _ro, ...copy } = d;
    // A copy of an event from the web goes into one of your own calendars.
    newEvent({ ...copy, ...(d.readOnly ? { calendarId: undefined, repeat: d.repeat?.custom ? null : d.repeat } : {}), title: d.title ? `${d.title} (copy)` : "" });
  };
  return (
    <Popover.Root open onOpenChange={(o) => !o && onClose()}>
      <At rect={state.rect} />
      <Popover.Portal>
        <Popover.Content className="popover event-card" {...cardSide()} sideOffset={8} collisionPadding={16} aria-label={e.title || "Event"}
          tabIndex={-1} onOpenAutoFocus={(ev) => { ev.preventDefault(); (ev.currentTarget as HTMLElement).focus(); }}>
          <div className="event-card-tools">
            {!e.readOnly && <IconButton label="Edit event" size="sm" onClick={edit}><Pencil size={18} /></IconButton>}
            <IconButton label="Duplicate" size="sm" onClick={duplicate} disabled={!d}><Copy size={18} /></IconButton>
            {!e.readOnly && (
              <IconButton label="Delete event" size="sm" onClick={() => { onClose(); void deleteEvent(acct.index, e, onChanged); }}><Trash2 size={18} /></IconButton>
            )}
            <IconButton label="Close" size="sm" onClick={onClose}><X size={18} /></IconButton>
          </div>
          <div className="event-card-title">
            <span className="swatch lg" style={{ background: e.color ?? calendar?.color }} aria-hidden />
            <h3>{e.title || "(No title)"}</h3>
          </div>
          <div className="event-card-row muted">{formatWhen(when)}{!e.busy && " · Free"}</div>
          {d?.repeat && <div className="event-card-row muted"><Repeat size={18} aria-hidden /> {repeatText(d.repeat, d.start)}</div>}
          {d && (d.eventZone || d.eventEndZone) && !e.allDay && (
            <div className="event-card-row muted">
              <Globe size={18} aria-hidden />
              {(() => {
                const own = d.eventZone ?? zone;
                const ownEnd = d.eventEndZone ?? own;
                const s = instantToWall(e.start, own);
                const en = instantToWall(e.end, ownEnd);
                return own === ownEnd
                  ? `${formatWhen({ allDay: false, start: s, end: en })} in ${own.replace(/_/g, " ")} (${zoneOffset(own, wallToMs(s, own))})`
                  : `From ${s.slice(11)} ${own.replace(/_/g, " ")} to ${en.slice(11)} ${ownEnd.replace(/_/g, " ")}`;
              })()}
            </div>
          )}
          {d?.video && (
            <a className="btn btn-primary event-join" href={d.video} target="_blank" rel="noopener noreferrer"><Video size={18} /> Join video call</a>
          )}
          {e.location && (
            <div className="event-card-row">
              <MapPin size={18} aria-hidden />
              <a href={`https://www.openstreetmap.org/search?query=${encodeURIComponent(e.location)}`} target="_blank" rel="noopener noreferrer">{e.location}</a>
            </div>
          )}
          {d?.description && <div className="event-card-row event-description"><Text size={18} aria-hidden /><div>{linked(d.description)}</div></div>}
          {d && (d.attendees.length > 0 || d.organizer) && <Guests inv={d} me={acct.identities.map((i) => i.address)} />}
          {d?.response && <EventAnswer id={e.id} answer={d.response} onChanged={onChanged} />}
          {!!d?.reminders?.length && (
            <div className="event-card-row muted"><Bell size={18} aria-hidden /><div>{d.reminders.map((r) => <div key={`${r.method}${r.minutes}`}>{reminderText(r, d.allDay)}</div>)}</div></div>
          )}
          {calendar && <div className="event-card-row muted"><CalendarDays size={18} aria-hidden /> {calendar.name}</div>}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

// ---------------------------------------------------------------- search

/** Events found by the search box, grouped by day, newest first. */
function CalendarSearch({ query }: { query: string }) {
  const acct = useAccount();
  const zone = useCalendarZone();
  const calendars = useCalendars().data?.calendars ?? [];
  const found = useQuery({ queryKey: ["calendar-search", acct.index, query, zone], queryFn: () => api.searchEvents(acct.index, query, zone) });
  const days = useMemo(() => {
    const groups = new Map<string, { e: EventSummary; start: string; end: string }[]>();
    for (const e of found.data?.events ?? []) {
      const start = e.allDay ? e.start : instantToWall(e.start, zone);
      const end = e.allDay ? e.end : instantToWall(e.end, zone);
      const day = start.slice(0, 10);
      groups.set(day, [...(groups.get(day) ?? []), { e, start, end }]);
    }
    return [...groups.entries()];
  }, [found.data, zone]);
  return (
    <>
      <div className="toolbar calendar-toolbar">
        <IconButton label="Back to the calendar" onClick={() => navigate(calendarPath(acct.index))}><ArrowLeft size={20} /></IconButton>
        <h2 className="calendar-title">Events matching “{query}”</h2>
      </div>
      <div className="settings">
        {found.isPending ? (
          <div className="empty"><div className="spinner lg" /></div>
        ) : found.error ? (
          <div className="empty"><p className="form-error">{found.error.message}</p></div>
        ) : !days.length ? (
          <div className="empty"><h3>No events match</h3><p>Searches look in titles, places and descriptions.</p></div>
        ) : (
          <ul className="search-results">
            {days.map(([day, list]) => (
              <li key={day} className="search-day">
                <button type="button" className="search-date" onClick={() => navigate(calendarPath(acct.index, "day", day))}>
                  {Temporal.PlainDate.from(day).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}
                </button>
                <ul>
                  {list.map(({ e, start, end }) => (
                    <li key={e.id}>
                      <button type="button" className="search-event" onClick={() => openEvent(e)}>
                        <span className="swatch" style={{ background: e.color ?? calendars.find((c) => c.id === e.calendarId)?.color }} aria-hidden />
                        <span className="search-when">{e.allDay ? "All day" : formatWhen({ allDay: false, start, end }).split(" · ").pop()}</span>
                        <span className="search-what">{e.title || "(No title)"}{e.location && <span className="muted"> · {e.location}</span>}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
