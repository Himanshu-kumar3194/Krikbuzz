'use strict';
// Fictional teams and players for the demo match (no real people).
const TEAMS = {
  a: {
    name: 'Krik Kings',
    players: ['Aarav Mehta', 'Rohan Verma', 'Kabir Singh', 'Dev Nair', 'Ishaan Rao', 'Vihaan Patel',
      'Arjun Kulkarni', 'Yash Chauhan', 'Tanay Iyer', 'Neil Bhatt', 'Samar Joshi'],
  },
  b: {
    name: 'Buzz Blasters',
    players: ['Aditya Menon', 'Rahul Desai', 'Karan Malhotra', 'Sahil Khanna', 'Manav Reddy', 'Pranav Gill',
      'Veer Saxena', 'Harsh Pandey', 'Zayan Qureshi', 'Omkar Shinde', 'Dhruv Bose'],
  },
};
for (const t of Object.values(TEAMS)) t.bowlers = t.players.slice(6, 11);

module.exports = { TEAMS };
