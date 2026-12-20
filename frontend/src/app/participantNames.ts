import { useEffect, useState } from 'react';
import type { Participant } from '../api/types';
import { useApiClient } from '../auth/AuthProvider';

/**
 * id → отображаемое имя, когда список коллег доступен; иначе null и имя
 * показывается сокращённым ID. Отказ API не скрывается молча: короткий ID —
 * честное значение, а не выдуманное имя.
 */
export function useParticipantNames(): Map<string, string> | null {
  const client = useApiClient();
  const [names, setNames] = useState<Map<string, string> | null>(null);

  useEffect(() => {
    let active = true;
    client
      .listParticipants()
      .then((list: Participant[]) => {
        if (active) {
          setNames(new Map(list.map((p) => [p.id, p.display_name])));
        }
      })
      .catch(() => {
        if (active) {
          setNames(null);
        }
      });
    return () => {
      active = false;
    };
  }, [client]);

  return names;
}

export function shortId(id: string): string {
  return id.slice(0, 8);
}

/** Имя коллеги или честный сокращённый ID, если список недоступен. */
export function nameFor(
  names: Map<string, string> | null,
  participantId: string | null | undefined,
): string {
  if (!participantId) {
    return '—';
  }
  return names?.get(participantId) ?? shortId(participantId);
}

/** «display_name (@handle)»; без handle — просто имя. */
export function participantLabel(participant: Participant): string {
  return participant.handle
    ? `${participant.display_name} (@${participant.handle})`
    : participant.display_name;
}

/**
 * id → «display_name (@handle)», когда список участников доступен; иначе null
 * и вызывающий показывает честный сокращённый ID.
 */
export function useParticipantLabels(): Map<string, string> | null {
  const client = useApiClient();
  const [labels, setLabels] = useState<Map<string, string> | null>(null);

  useEffect(() => {
    let active = true;
    client
      .listParticipants()
      .then((list: Participant[]) => {
        if (active) {
          setLabels(new Map(list.map((p) => [p.id, participantLabel(p)])));
        }
      })
      .catch(() => {
        if (active) {
          setLabels(null);
        }
      });
    return () => {
      active = false;
    };
  }, [client]);

  return labels;
}
