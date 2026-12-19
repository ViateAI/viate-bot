import { useEffect, useState } from "react";
import type { ModelChannelChoice } from "./api.js";

export function channelLabel(channel: ModelChannelChoice): string {
  return channel.isDefault ? `${channel.name}（默认）` : channel.name;
}

export function defaultChannelFor(channels: readonly ModelChannelChoice[]): ModelChannelChoice | undefined {
  return channels.find((channel) => channel.isDefault) ?? channels[0];
}

export function firstChannelModel(channel: ModelChannelChoice | undefined): string {
  return channel?.models[0]?.id ?? "";
}

export function deriveProfileSelection(
  channels: readonly ModelChannelChoice[],
  modelChannelId: string | null,
  model: string,
): { channelId: string; model: string } {
  const bound = channels.find((channel) => channel.id === (modelChannelId ?? ""));
  if (bound) {
    if (model.length > 0 && (bound.allowCustomModels || bound.models.some((item) => item.id === model))) {
      return { channelId: bound.id, model };
    }
    return { channelId: bound.id, model: firstChannelModel(bound) };
  }
  const channel = defaultChannelFor(channels);
  if (!channel) return { channelId: "", model };
  return {
    channelId: channel.id,
    model: channel.models.some((item) => item.id === model) ? model : firstChannelModel(channel),
  };
}

export function modelLabel(model: { id: string; label?: string; vision?: boolean }): string {
  const name = model.label && model.label !== model.id ? `${model.label} · ${model.id}` : model.id;
  return model.vision ? `${name}（看图）` : name;
}

const field = "ui-field";

export function ChannelModelPicker({
  channels,
  channelId,
  model,
  onChange,
  prefix,
  allowEmptyChannel = false,
  emptyChannelLabel = "按模板 / 默认渠道",
  error,
}: {
  channels: readonly ModelChannelChoice[];
  channelId: string;
  model: string;
  onChange: (next: { channelId: string; model: string }) => void;
  prefix: string;
  allowEmptyChannel?: boolean;
  emptyChannelLabel?: string;
  error?: string | undefined;
}) {
  const channel = channels.find((item) => item.id === channelId);
  const listedModel = channel?.models.find((item) => item.id === model);
  const [customOpen, setCustomOpen] = useState(false);
  useEffect(() => {
    setCustomOpen(false);
  }, [channelId]);
  const customAllowed = channel?.allowCustomModels === true;
  const showCustomInput = customAllowed && (customOpen || (model.length > 0 && listedModel === undefined) || channel?.models.length === 0);
  const selectValue = channel?.models.length === 0 ? "__custom__" : showCustomInput && listedModel === undefined ? "__custom__" : model;

  function changeChannel(nextId: string) {
    const next = channels.find((item) => item.id === nextId);
    if (!next) {
      setCustomOpen(false);
      onChange({ channelId: "", model: "" });
      return;
    }
    const keep = next.models.some((item) => item.id === model) ? model : firstChannelModel(next);
    setCustomOpen(false);
    onChange({ channelId: next.id, model: keep });
  }

  return (
    <>
      <label className="grid min-w-0 gap-1 text-sm">
        渠道
        <select
          data-testid={`${prefix}-channel`}
          className={`${field} min-w-0`}
          value={channelId}
          onChange={(event) => changeChannel(event.target.value)}
        >
          {allowEmptyChannel ? <option value="">{emptyChannelLabel}</option> : null}
          {channels.map((item) => (
            <option key={item.id} value={item.id}>
              {channelLabel(item)}
            </option>
          ))}
        </select>
      </label>
      <label className="grid min-w-0 gap-1 text-sm">
        模型
        {channel && (channel.models.length > 0 || !customAllowed) ? (
          <select
            data-testid={`${prefix}-model`}
            className={`${field} min-w-0`}
            value={selectValue}
            onChange={(event) => {
              const value = event.target.value;
              if (value === "__custom__") {
                setCustomOpen(true);
                onChange({ channelId, model: "" });
                return;
              }
              setCustomOpen(false);
              onChange({ channelId, model: value });
            }}
          >
            {channel.models.map((item) => (
              <option key={item.id} value={item.id}>
                {modelLabel(item)}
              </option>
            ))}
            {customAllowed ? <option value="__custom__">自定义模型…</option> : null}
          </select>
        ) : null}
        {!channel ? (
          <input
            data-testid={`${prefix}-model`}
            className={field}
            value={model}
            placeholder="模型名称"
            onChange={(event) => onChange({ channelId, model: event.target.value })}
          />
        ) : showCustomInput ? (
          <input
            data-testid={`${prefix}-custom-model`}
            className={field}
            value={model}
            placeholder="输入自定义模型名"
            onChange={(event) => onChange({ channelId, model: event.target.value })}
          />
        ) : null}
        {channel && !customAllowed && channel.models.length === 0 ? <span className="text-xs text-muted">该渠道还没有可用模型，请先在后台渠道页添加。</span> : null}
        {customAllowed ? <span className="text-xs text-muted">该渠道允许手填自定义模型名。</span> : null}
        {error ? <span className="text-danger">{error}</span> : null}
      </label>
    </>
  );
}
