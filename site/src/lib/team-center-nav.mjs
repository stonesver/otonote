import {teamSection, teamHref} from './team-center-navigation.mjs';

class TeamCenterNav extends HTMLElement {
  connectedCallback() {
    const screen = this.dataset.screen;
    const params = new URLSearchParams(location.search);
    const section = teamSection(screen, params);
    for (const a of this.querySelectorAll('[data-section]')) {
      if (a.dataset.section === section) {
        a.setAttribute('aria-current','page');
        a.removeAttribute('href');
      }
    }
    for (const a of this.querySelectorAll('[data-method]')) {
      if (a.dataset.method === screen) {
        a.setAttribute('aria-current','page');
        a.removeAttribute('href');
      }
    }
    if (screen === 'batch' && section === 'event') {
      const methods = this.querySelector('.tc-methods');
      methods.querySelector('[data-method="auto"]').remove();
      const event = methods.querySelector('[data-method="single"]');
      event.textContent = '活动收益';
      event.href = teamHref('event',{params:{eventMode:'challenge',eventId:params.get('eventId')}});
      methods.querySelector('[data-method="batch"]').textContent = '挑战判档';
    }
  }
}

if (!customElements.get('team-center-nav')) customElements.define('team-center-nav', TeamCenterNav);
