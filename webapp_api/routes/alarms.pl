get '/api/alarms' => sub ($c) {
    $c->render(json => AlarmService::list_alarms($c->stash('session')));
};

post '/api/alarms' => sub ($c) {
    my $body = $c->req->json || {};
    $c->render(json => AlarmService::create_alarm($c->stash('session'), $body));
};

get '/api/alarm_detail' => sub ($c) {
    my $id = $c->param('id');
    $c->render(json => AlarmService::get_alarm($c->stash('session'), $id));
};

for my $method (qw(post put)) {
    app->routes->$method('/api/alarm_detail' => sub ($c) {
        my $id = $c->param('id');
        my $body = $c->req->json || {};
        $c->render(json => AlarmService::update_alarm($c->stash('session'), $id, $body));
    });
}

del '/api/alarm_detail' => sub ($c) {
    my $id = $c->param('id');
    $c->render(json => AlarmService::delete_alarm($c->stash('session'), $id));
};

get '/api/alarm_templates' => sub ($c) {
    $c->render(json => AlarmService::list_templates($c->stash('session')));
};
