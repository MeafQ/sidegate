package daemon

import (
	"encoding/json"
	"net/http"
)

// apiRoutes registers the API's routes under the base path. Only the gateway's own page, through nginx's
// hook, reaches them.
type apiRoutes struct {
	w   *web
	mux *http.ServeMux
}

// handle serves h for method and path.
func (rt apiRoutes) handle(method, path string, h http.Handler) {
	rt.mux.Handle(method+" "+rt.w.base+path, h)
}

// read serves h's answer as JSON.
func (rt apiRoutes) read(path string, h func(*http.Request) (any, *Answer)) {
	rt.handle(http.MethodGet, path, http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		value, refused := h(r)
		if refused != nil {
			writeAnswer(rw, refused)
			return
		}
		body, err := json.Marshal(value)
		if err != nil {
			writeAnswer(rw, unavailable())
			return
		}
		writeAnswer(rw, &Answer{Status: http.StatusOK, Body: body})
	}))
}

// write is a page write of at most maxBody.
func (rt apiRoutes) write(method, path string, parse func(*http.Request, []byte) (Command, *Answer)) {
	rt.handle(method, path, rt.w.mutation(maxBody, parse))
}
