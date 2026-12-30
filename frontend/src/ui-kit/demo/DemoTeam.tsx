import { useState } from 'react';
import {
  Avatar,
  Button,
  Card,
  IconButton,
  StatusBadge,
  Tabs,
  Tag,
  useToast,
} from '../../shared/ds';
import { IconMore } from '../../shared/ui/icons';
import { DemoShell } from '../DemoShell';
import { DEMO_COLLEAGUES, MEMBER_STATUS_META } from './demoData';

const KIND_TABS = [
  { id: 'all', label: 'Все' },
  { id: 'human', label: 'Люди' },
  { id: 'ai', label: 'ИИ-коллеги' },
];

export function DemoTeam() {
  const { toast } = useToast();
  const [tab, setTab] = useState('all');

  const members = DEMO_COLLEAGUES.filter(
    (member) => tab === 'all' || member.kind === tab,
  );

  return (
    <DemoShell
      active="team"
      title="Команда"
      actions={
        <Button
          variant="primary"
          onClick={() =>
            toast({ tone: 'info', message: 'Приглашение — демо, ссылка не отправляется' })
          }
        >
          Пригласить
        </Button>
      }
    >
      <Tabs
        items={KIND_TABS}
        value={tab}
        onChange={setTab}
        variant="pills"
        ariaLabel="Фильтр команды"
      />
      <div className="kit-team-grid">
        {members.map((member) => {
          const statusMeta = MEMBER_STATUS_META[member.status];
          return (
            <Card key={member.id} className="kit-team-card">
              <div className="kit-member-head">
                <Avatar
                  name={member.name}
                  size={76}
                  portrait={member.portrait}
                  status={member.status}
                />
                <div className="kit-member-info">
                  <span className="kit-member-name">{member.name}</span>
                  <span className="kit-member-role">{member.role}</span>
                  <span className="kit-member-badges">
                    <StatusBadge tone={statusMeta.tone}>{statusMeta.label}</StatusBadge>
                    <Tag>{member.kind === 'ai' ? 'ИИ-коллега' : 'Человек'}</Tag>
                  </span>
                </div>
              </div>
              <p className="kit-member-desc">{member.description}</p>
              <div className="kit-member-actions">
                <Button
                  size="sm"
                  onClick={() => toast({ tone: 'info', message: `Профиль ${member.name} — демо` })}
                >
                  Профиль
                </Button>
                <IconButton
                  label="Действия"
                  size="sm"
                  onClick={() => toast({ tone: 'info', message: 'Меню действий — демо' })}
                >
                  <IconMore size={16} />
                </IconButton>
              </div>
            </Card>
          );
        })}
      </div>
    </DemoShell>
  );
}
