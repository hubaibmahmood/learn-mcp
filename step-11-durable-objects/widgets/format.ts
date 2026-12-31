// Plain number and date text. Everything a widget shows is a string made here and rendered as TEXT by React, never as HTML.
export const money = (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const whole = (value: number) => value.toLocaleString();
