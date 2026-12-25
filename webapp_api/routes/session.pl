get '/api/session' => sub ($c) {
    my $s = $c->stash('session');
    $c->render(json => { authenticated => Mojo::JSON->true, session => $s });
};

post '/api/logout' => sub ($c) {
    $c->render(json => { success => Mojo::JSON->true });
};
