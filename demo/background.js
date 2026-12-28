import {
	alert,
	confirm,
	prompt,
	localWebExtAlertHtml,
	showErrors,
} from 'webext-alert';
// The demo build emits the page (`index.html`, `index.js` and `index.css`) next to this file
localWebExtAlertHtml('index.html');

console.log('Background script started');

setTimeout(async () => {
	await showErrors(async () => {
		const name = await prompt('What is your name?', 'Anonymous');
		console.log('Name entered:', name);
		if (name !== null && await confirm(`Hello ${name}, is this correct?`)) {
			console.log('Confirmed');
			await alert('Great!');
		} else {
			throw new Error('Error: Cancelled?! :(');
		}
	});
}, 2000);
