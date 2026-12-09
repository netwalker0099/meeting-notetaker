import { useEffect, useState } from "react";
import {
  api,
  type Meeting,
  type ResourceRecord,
  type ResourceSample,
} from "./api";

/** What this meeting cost the box, against the settings that were in force. Live: latest sample; finished: summary. */
export function ResourcePanel({
  meeting,
  isLive,
}: {
  meeting: Meeting;
  isLive: boolean;
}) {
  const [rec, setRec] = useState<ResourceRecord | null>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .resources(meeting)
        .then((r) => alive && (setRec(r), setMissing(false)))
        .catch(() => alive && setMissing(true));
    load();
    const t = setInterval(load, isLive ? 15000 : 60000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [meeting.id, isLive]);

  if (missing || !rec) {
    return (
      <section className="notes-card">
        <h4>Resources</h4>
        <p className="muted small">
          {isLive
            ? "Sampling starts when the bot container is up."
            : "No resource record for this meeting."}
        </p>
      </section>
    );
  }

  const last = rec.samples[rec.samples.length - 1] as
    ResourceSample | undefined;
  const sum = rec.summary;
  const cfg = rec.config;

  return (
    <section className="notes-card res">
      <h4>Resources</h4>
      <p className="res-tag" title="Settings in force during this meeting">
        {cfg.tag}
      </p>
      {rec.reconstructed && (
        <p className="muted small">{rec.reconstructed}</p>
      )}
      <p className="muted small">
        {cfg.stt.engine ? `${cfg.stt.engine} ` : ""}
        {cfg.stt.model_size} {cfg.stt.compute_type} on {cfg.gpu.name ?? "GPU"}
        {cfg.gpu.source === null ? " (no GPU sampler)" : ""} ·{" "}
        {cfg.bot.reconfirm_sec !== null
          ? `reconfirm ${cfg.bot.reconfirm_sec}s`
          : "reconfirm stock"}
        {cfg.bot.max_buffer_sec !== null
          ? ` · cap ${cfg.bot.max_buffer_sec}s`
          : ""}
        {cfg.stt.max_active_requests !== null
          ? ` · admit ${cfg.stt.max_active_requests}`
          : ""}
      </p>

      {sum ? (
        <dl className="res-grid">
          <dt>GPU, this meeting</dt>
          <dd>
            {sum.gpu_share_pct}% of one card{" "}
            <span className="muted">
              {sum.stt_gpu_s_per_min} STT-s/min, from the worker log
            </span>
          </dd>
          <dt>STT</dt>
          <dd>
            {sum.stt_requests_per_min}/min{" "}
            <span className="muted">
              {sum.reprocess_factor !== null
                ? `· ${sum.reprocess_factor}x audio`
                : ""}
            </span>
          </dd>
          <dt>Bot container</dt>
          <dd>
            {sum.bot_cpu_avg_pct ?? "–"}% CPU{" "}
            <span className="muted">
              {sum.bot_cpu_max_pct ?? "–"}% peak · {sum.bot_mem_max_mb ?? "–"}{" "}
              MB
            </span>
          </dd>
          <dt>STT worker</dt>
          <dd>
            {sum.worker_cpu_avg_pct ?? "–"}% CPU{" "}
            <span className="muted">container, all meetings</span>
          </dd>
          <dt>Docker total</dt>
          <dd>
            {sum.stack_cpu_avg_pct ?? "–"}% CPU{" "}
            <span className="muted">
              {sum.stack_mem_max_mb ?? "–"} MB peak · Vexa containers only
            </span>
          </dd>
          <dt>Network</dt>
          <dd>
            {sum.net_in_mbps ?? "–"} Mbps in{" "}
            <span className="muted">
              {sum.net_out_mbps ?? "–"} out · {sum.net_in_mb ?? "–"} MB total ·
              bot container
            </span>
          </dd>
          <dt>GPU util, stack</dt>
          <dd>
            {sum.gpu_util_stack_avg_pct ?? "–"}% avg{" "}
            <span className="muted">
              {sum.gpu_util_stack_max_pct ?? "–"}% peak ·{" "}
              {sum.gpu_power_stack_avg_w ?? "–"} W · card minus{" "}
              {cfg.gpu.desktop_baseline_pct}% desktop
            </span>
          </dd>
          <dt>Card total</dt>
          <dd>
            <span className="muted">
              {sum.gpu_util_avg_pct ?? "–"}% util avg,{" "}
              {sum.gpu_util_max_pct ?? "–"}% peak, {sum.gpu_power_avg_w ?? "–"}{" "}
              W · whole GPU
            </span>
          </dd>
          <dt>Span</dt>
          <dd>
            {sum.minutes} min{" "}
            <span className="muted">
              {sum.samples} samples
              {sum.live_meetings_avg > 1
                ? ` · ${sum.live_meetings_avg} meetings live, STT shared`
                : ""}
            </span>
          </dd>
        </dl>
      ) : last ? (
        <dl className="res-grid">
          <dt>STT</dt>
          <dd>
            {rate(last.stt_requests, rec)}/min{" "}
            <span className="muted">
              {last.stt_gpu_s} STT-s in the last window, worker log
            </span>
          </dd>
          <dt>Bot container</dt>
          <dd>
            {last.bot_cpu_pct ?? "–"}% CPU{" "}
            <span className="muted">{last.bot_mem_mb ?? "–"} MB</span>
          </dd>
          <dt>Docker total</dt>
          <dd>
            {last.stack_cpu_pct ?? "–"}% CPU{" "}
            <span className="muted">
              {last.stack_mem_mb ?? "–"} MB · {last.stack_containers ?? "–"}{" "}
              containers
            </span>
          </dd>
          <dt>Network</dt>
          <dd>
            {mbps(rec)} Mbps in{" "}
            <span className="muted">
              {last.bot_rx_bytes !== null
                ? `${(last.bot_rx_bytes / 1e6).toFixed(0)} MB so far · bot container`
                : ""}
            </span>
          </dd>
          <dt>GPU util, stack</dt>
          <dd>
            {last.gpu_util_stack_pct ?? "–"}%{" "}
            <span className="muted">
              {last.gpu_power_stack_w ?? "–"} W · card minus{" "}
              {cfg.gpu.desktop_baseline_pct}% desktop
            </span>
          </dd>
          <dt>Card total</dt>
          <dd>
            <span className="muted">
              {last.gpu_util_pct ?? "–"}% util, {last.gpu_power_w ?? "–"} W,{" "}
              {last.gpu_mem_mb ?? "–"} MB · whole GPU
            </span>
          </dd>
          <dt>Samples</dt>
          <dd>
            {rec.samples.length}{" "}
            <span className="muted">
              {last.live_meetings > 1
                ? `· ${last.live_meetings} meetings live`
                : ""}
            </span>
          </dd>
        </dl>
      ) : (
        <p className="muted small">First sample pending.</p>
      )}
    </section>
  );
}

function rate(perWindow: number, rec: ResourceRecord): string {
  const s = rec.samples;
  if (s.length < 2) return String(perWindow);
  const dt =
    (Date.parse(s[s.length - 1].at) - Date.parse(s[s.length - 2].at)) / 60000;
  return dt > 0 ? (perWindow / dt).toFixed(1) : String(perWindow);
}

function mbps(rec: ResourceRecord): string {
  const s = rec.samples.filter((x) => x.bot_rx_bytes !== null);
  if (s.length < 2) return "–";
  const a = s[s.length - 2];
  const b = s[s.length - 1];
  const dt = (Date.parse(b.at) - Date.parse(a.at)) / 1000;
  return dt > 0
    ? (((b.bot_rx_bytes! - a.bot_rx_bytes!) * 8) / dt / 1e6).toFixed(2)
    : "–";
}
