# Drone Delivery Break-even Optimization

An interactive model of drone delivery break-even economics, built on the stochastic
Markov decision process of Chen, Hu & Solak (2021), "Improved delivery policies for
future drone-based delivery systems" (EJOR 294(3)), with the NPV and ROI measures of
Filiopoulou et al. (2025), "Drone-as-a-Service for last-mile delivery".

Each input panel is one term of the model (service zones, product categories,
decision periods, service rate, delivery promise and delay cost, fixed and variable
costs, fleet size, price). The page simulates many operating days and reports:

- the flat-rate break-even fee p^F per delivery and per item, against a courier price
- the optimal fleet size K* and the cost of one drone more or fewer
- the order volume at which drones break even with the courier
- break-even fees by zone and category, the queue through the day, NPV, ROI and payback

Open `index.html` in a browser; no build step. `sim.js` is the model and also runs in
Node (`require('./sim.js')`). Example values are placeholders, not quotes. Settings are
kept in your browser; use Export setup to save a copy.
