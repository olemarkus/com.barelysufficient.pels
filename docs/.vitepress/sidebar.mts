import type { DefaultTheme } from 'vitepress';

export const navItems: DefaultTheme.NavItem[] = [
  { text: 'App Store', link: 'https://homey.app/a/com.barelysufficient.pels' },
  { text: 'Getting Started', link: '/getting-started' },
  { text: 'Start by problem', link: '/#start-by-problem' },
  { text: 'Configuration', link: '/configuration' },
  { text: 'Troubleshooting', link: '/troubleshooting' },
];

export const sidebar: DefaultTheme.SidebarItem[] = [
  {
    text: 'Start Here',
    items: [
      { text: 'Overview', link: '/' },
      { text: 'For norske hjem', link: '/stromstyring-norge' },
      { text: 'Getting Started', link: '/getting-started' },
      { text: 'Configuration', link: '/configuration' },
      { text: 'Using Homey Energy', link: '/homey-energy' },
      { text: 'Meter Areas', link: '/meter-areas' },
    ],
  },
  {
    text: 'Understand PELS',
    items: [
      { text: 'How PELS Decides', link: '/how-pels-decides' },
      { text: 'Glossary', link: '/glossary' },
      { text: 'Tips and Best Practices', link: '/tips-and-best-practices' },
    ],
  },
  {
    text: 'Troubleshooting',
    items: [
      { text: 'When something goes wrong', link: '/troubleshooting' },
      { text: 'Get help', link: '/support' },
    ],
  },
  {
    text: 'Use Cases',
    items: [
      { text: 'EV charging under a power limit', link: '/use-cases/homey-ev-charging-power-limit' },
      {
        text: 'Hot water and heating in cheap hours',
        link: '/use-cases/homey-water-heater-cheap-hours',
      },
      {
        text: 'Home, Away, Night and Vacation energy modes',
        link: '/use-cases/homey-home-away-night-energy-modes',
      },
      {
        text: 'Temporarily change a heater temperature',
        link: '/use-cases/homey-temporary-heater-temperature',
      },
      {
        text: 'Solar and a home battery',
        link: '/use-cases/homey-solar-home-battery',
      },
    ],
  },
  {
    text: 'Cost & Scheduling',
    items: [
      { text: 'Compare Cost-Saving Functions', link: '/cost-saving-functions' },
      { text: 'Daily Energy Budget', link: '/daily-budget' },
      { text: 'Solar and Self-Consumption', link: '/solar' },
      { text: 'Weather Insight', link: '/weather-insight' },
      { text: 'Smart Tasks', link: '/smart-tasks' },
      { text: 'Deadline Charging With State of Charge', link: '/how-to-deadline-charging-soc' },
      { text: 'Book Cheap Hours With Flows', link: '/how-to-book-cheap-hours-with-flows' },
      { text: 'Price Tags in Flow & HomeyScript', link: '/price-tags' },
    ],
  },
  {
    text: 'Device Integrations',
    items: [
      { text: 'Configure an EV Charger', link: '/ev-charger' },
      { text: 'Configure an Easee EV Charger', link: '/easee-ev-charger' },
      { text: 'Configure a Zaptec EV Charger', link: '/zaptec-ev-charger' },
      { text: 'Configure a Futurehome EV Charger', link: '/futurehome-ev-charger' },
      { text: 'Tesla vehicle charging', link: '/tesla-charging' },
      { text: 'Configure an OSO Water Heater', link: '/oso-water-heater' },
      { text: 'Start a Dishwasher', link: '/appliances' },
      {
        text: 'Wire a Flow-Based Load Device',
        link: '/how-to-headroom-expected-power-flow-control',
      },
      {
        text: 'Limit Through a Virtual Thermostat',
        link: '/how-to-virtual-thermostat-power',
      },
      { text: 'Custom Control With an External Meter', link: '/how-to-virtual-dishwasher-power' },
    ],
  },
  {
    text: 'Reference',
    items: [
      { text: 'Technical Reference', link: '/technical' },
      { text: 'Plan States', link: '/plan-states' },
      { text: 'Daily Budget Weighting', link: '/daily-budget-weights' },
      { text: 'Architecture Contract', link: '/architecture' },
      { text: 'Flow Cards', link: '/flow-cards' },
      { text: 'PELS Insights', link: '/insights-device' },
      { text: 'Dashboard Widgets', link: '/widgets' },
    ],
  },
  {
    text: 'Contributing',
    items: [
      { text: 'Contributor Setup', link: '/contributor-setup' },
    ],
  },
];
