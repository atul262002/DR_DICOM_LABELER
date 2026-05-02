/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        sans: ["DM Sans", "system-ui", "sans-serif"],
        mono: ["JetBrains Mono", "ui-monospace", "monospace"],
      },
      colors: {
        surface: {
          DEFAULT: "#0f1419",
          raised: "#1a222d",
          overlay: "#242f3d",
        },
        accent: {
          DEFAULT: "#3d9cf5",
          muted: "#2a6fa8",
        },
      },
    },
  },
  plugins: [],
};
