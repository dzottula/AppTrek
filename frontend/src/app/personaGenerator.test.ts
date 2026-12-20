import { describe, it, expect } from 'vitest';
import {
  generatePersona,
  genderLabel,
  handleFromName,
  uniqueHandle,
} from './personaGenerator';

describe('generatePersona (CR-05)', () => {
  it('respects the requested gender in name, legend and traits', () => {
    for (let i = 0; i < 30; i += 1) {
      const female = generatePersona([], 'female');
      expect(female.gender).toBe('female');
      expect(['Эмма', 'Алиса', 'Елена', 'Ника', 'Вера', 'Софья', 'Мира', 'Даря']).toContain(female.name);
      const male = generatePersona([], 'male');
      expect(male.gender).toBe('male');
      expect(['Марк', 'Оливер', 'Тимур', 'Артём', 'Виктор', 'Лев', 'Глеб', 'Данила']).toContain(male.name);
    }
  });

  it('never picks the system secretary role randomly', () => {
    for (let i = 0; i < 60; i += 1) {
      const persona = generatePersona();
      expect(persona.role).not.toBe('system_secretary');
      expect(['developer', 'reviewer']).toContain(persona.role);
    }
  });

  it('repeated generation with a fixed gender keeps the gender', () => {
    let current = generatePersona([], 'female');
    for (let i = 0; i < 10; i += 1) {
      const next = generatePersona([], current.gender);
      expect(next.gender).toBe('female');
      current = next;
    }
  });

  it('avoids taken handles', () => {
    const persona = generatePersona(['emma', 'alisa'], 'female');
    expect(['emma', 'alisa']).not.toContain(persona.handle);
    expect(persona.handle).toMatch(/^[a-z0-9_.-]{3,32}$/);
  });
});

describe('handleFromName / uniqueHandle', () => {
  it('transliterates cyrillic names', () => {
    expect(handleFromName('Эмма')).toBe('emma');
    expect(handleFromName('Даря')).toBe('darya');
  });

  it('suffixes on collision', () => {
    expect(uniqueHandle('emma', ['emma'])).toBe('emma.2');
    expect(uniqueHandle('emma', [])).toBe('emma');
  });
});

describe('genderLabel', () => {
  it('renders the grammatical gender label', () => {
    expect(genderLabel('female', 'ru')).toBe('Она');
    expect(genderLabel('male', 'ru')).toBe('Он');
    expect(genderLabel('female', 'en')).toBe('She');
  });
});
