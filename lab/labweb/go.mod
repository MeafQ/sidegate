module sidegate/lab/labweb

go 1.27.4

require (
	gopkg.in/yaml.v3 v3.0.1
	sidegate v0.0.0
)

// The stand-in orders release tags by the updater's own rule.
replace sidegate => ../..
