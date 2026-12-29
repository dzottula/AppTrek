import { useState } from 'react';
import {
  Button,
  Card,
  Dialog,
  Input,
  Select,
  Switch,
  Textarea,
  useToast,
  type SelectOption,
} from '../../shared/ds';
import { DemoShell } from '../DemoShell';
import { DEMO_SETTINGS_DEFAULTS } from './demoData';

const MODEL_OPTIONS: SelectOption[] = [
  { value: 'glm-5.3-flash', label: 'GLM-5.3 Flash' },
  { value: 'glm-5.4', label: 'GLM-5.4' },
  { value: 'qwen-local', label: 'Локальная (Qwen)' },
];

export function DemoSettings() {
  const { toast } = useToast();
  const [model, setModel] = useState(DEMO_SETTINGS_DEFAULTS.model);
  const [autoModel, setAutoModel] = useState(DEMO_SETTINGS_DEFAULTS.autoModel);
  const [baseUrl, setBaseUrl] = useState(DEMO_SETTINGS_DEFAULTS.baseUrl);
  const [systemPrompt, setSystemPrompt] = useState(DEMO_SETTINGS_DEFAULTS.systemPrompt);
  const [emailNotifications, setEmailNotifications] = useState(
    DEMO_SETTINGS_DEFAULTS.emailNotifications,
  );
  const [budgetNotifications, setBudgetNotifications] = useState(
    DEMO_SETTINGS_DEFAULTS.budgetNotifications,
  );
  const [confirmOpen, setConfirmOpen] = useState(false);

  const reset = () => {
    setModel(DEMO_SETTINGS_DEFAULTS.model);
    setAutoModel(DEMO_SETTINGS_DEFAULTS.autoModel);
    setBaseUrl(DEMO_SETTINGS_DEFAULTS.baseUrl);
    setSystemPrompt(DEMO_SETTINGS_DEFAULTS.systemPrompt);
    setEmailNotifications(DEMO_SETTINGS_DEFAULTS.emailNotifications);
    setBudgetNotifications(DEMO_SETTINGS_DEFAULTS.budgetNotifications);
  };

  return (
    <DemoShell active="settings" title="Настройки проекта">
      <Card title="Модель по умолчанию">
        <div className="kit-form-stack">
          <Select
            label="Модель"
            options={MODEL_OPTIONS}
            value={model}
            onChange={(event) => setModel(event.target.value)}
          />
          <Switch
            label="Автоматически выбирать модель для задач"
            description="ИИ-коллеги подбирают модель под тип задачи"
            checked={autoModel}
            onChange={setAutoModel}
          />
          <Input
            label="Базовый URL провайдера"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            hint="Адрес, совместимый с OpenAI-протоколом"
            error="Укажите корректный https-адрес"
          />
          <Textarea
            label="Системная инструкция"
            value={systemPrompt}
            onChange={(event) => setSystemPrompt(event.target.value)}
            hint="Общая подсказка для ИИ-коллег по работе с проектом"
          />
        </div>
      </Card>

      <Card title="Уведомления">
        <div className="kit-form-stack">
          <Switch
            label="Почтовые уведомления"
            description="Дайджест по проекту раз в сутки"
            checked={emailNotifications}
            onChange={setEmailNotifications}
          />
          <Switch
            label="Уведомления о бюджетных лимитах"
            checked={budgetNotifications}
            onChange={setBudgetNotifications}
          />
        </div>
      </Card>

      <div className="ds-demo-actionbar">
        <Button variant="ghost" onClick={() => setConfirmOpen(true)}>
          Сбросить настройки
        </Button>
        <div className="ds-demo-actionbar-actions">
          <Button onClick={reset}>Отмена</Button>
          <Button
            variant="primary"
            onClick={() => toast({ tone: 'success', message: 'Настройки сохранены (демо)' })}
          >
            Сохранить
          </Button>
        </div>
      </div>

      <Dialog
        open={confirmOpen}
        title="Сбросить настройки?"
        description="Значения вернутся к демонстрационным умолчаниям. Реальные данные не затрагиваются."
        onClose={() => setConfirmOpen(false)}
        footer={
          <>
            <Button onClick={() => setConfirmOpen(false)}>Отмена</Button>
            <Button
              variant="danger"
              onClick={() => {
                reset();
                setConfirmOpen(false);
                toast({ tone: 'success', message: 'Настройки сброшены (демо)' });
              }}
            >
              Сбросить
            </Button>
          </>
        }
      />
    </DemoShell>
  );
}
